#!/usr/bin/env node
// PreToolUse guard for Claude Code sessions (Bash tool) and Antigravity sessions (run_command tool, with --agy)
// started by Taskboard. Blocks commands that would stop
// the running Taskboard server or its agents from inside a Taskboard task: an agent working on Taskboard itself once
// stopped the real server with `pkill -f "tsx server/index.ts"` while meaning to stop its own test server.
// Runs without the server, so it also protects during a restart. A denial refuses one call. The hook exits 0.
import { appendFileSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { commandCalls, commandStart, commandWords, gitOperation, gitReadOnly, gitWorkingTreeOnly, productionWrite, runsScript, runsShellScript, runsServerStop } from './script-command.mjs';

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
let cmd = '';
// Claude Code sends tool_input.command; agy sends toolCall.args.CommandLine
const agy = process.argv.includes('--agy');
if (agy && !process.env.TASK_ID) process.exit(0); // the agy plugin also runs in agy sessions that Taskboard did not start
try { const j = JSON.parse(input || '{}'); cmd = String((agy ? j.toolCall?.args?.CommandLine : j.tool_input?.command) || ''); } catch { process.exit(0); }

// the real server: the one this agent's Taskboard runs (TASKBOARD_DIR is only set for test servers)
const tbDir = process.env.TASKBOARD_DIR || join(homedir(), '.taskboard');
// Urgent mode permits ordinary commands, including code whose effects could not be classified.
const urgentFile = /^[A-Za-z0-9_-]+$/.test(process.env.TASK_ID || '') && process.env.TASK_ID !== 'controller' ? join(tbDir, 'urgent', process.env.TASK_ID + '.json') : '';
let urgent = false;
if (urgentFile) { try { urgent = JSON.parse(readFileSync(urgentFile, 'utf8'))?.taskId === process.env.TASK_ID; } catch { /* urgent mode is off */ } }
// These tb operations pass literal text to the server. Their arguments do not execute shell commands.
// Match the whole line. Shell operators outside quotes and expansions inside double quotes still need review.
const literalWord = /(?:'[^']*'|"(?:[^"$`\\]|\\[^\r\n])*"|\\[^\r\n]|[^\s;&|`$<>(){}'"\\#])+/.source;
const literalLine = new RegExp(`^(${literalWord})(?:[ \t]+(${literalWord}))*[ \t]*$`);
// These commands ask Taskboard to check a push or read its result. They do not run Git directly.
const tbPush = cmd.trim().match(/^(tb|\/[^\s]+)[ \t]+git[ \t]+(push-request|push-result)(?=[ \t]|$)/);
if (tbPush && (tbPush[1] === 'tb' || tbPush[1] === join(tbDir, 'bin', 'tb')) && literalLine.test(cmd.trim()))
  process.exit(0);
const tbText = cmd.trim().match(/^(tb|\/[^\s]+)[ \t]+(send|new|approve|pending|scope|permit|suggest|mail)(?=[ \t]|$)([\s\S]*)$/);
if (tbText && (tbText[1] === 'tb' || tbText[1] === join(tbDir, 'bin', 'tb')) &&
    literalLine.test(cmd.trim())) {
  const sub = tbText[3].trim().split(/\s+/, 1)[0];
  const inert = ['send', 'new', 'approve', 'suggest'].includes(tbText[2]) ||
    tbText[2] === 'pending' && sub === 'answer' ||
    ['scope', 'permit'].includes(tbText[2]) && sub === 'approve' ||
    tbText[2] === 'permit' && ['request', 'run-request'].includes(sub) ||
    tbText[2] === 'mail' && ['draft', 'revise', 'submit'].includes(sub);
  if (inert) process.exit(0);
}
let serverPid = '';
try { serverPid = String(JSON.parse(readFileSync(join(tbDir, 'server.pid'), 'utf8')).pid); } catch { /* not running */ }
const socket = process.env.TASKBOARD_TMUX_SOCKET || 'taskboard';

// each part of a command line separated by ; && || | or a newline is checked on its own
const calls = commandCalls(cmd);
const reasons = [];
const ownText = [];
let attached = [];
try {
  const value = JSON.parse(process.env.TASK_ATTACHED_WORKTREES || '[]');
  if (Array.isArray(value)) attached = value.filter(s => typeof s?.name === 'string' && typeof s?.path === 'string');
} catch { /* an older session may have no scope list */ }
const gitWrite = /^(?:add|commit|rebase|merge|reset|checkout|switch|push|pull|cherry-pick|revert|worktree|update-ref|stash|branch|tag)$/;
for (const words of calls) {
  const [bin, ...args] = words;
  const p = words.join(' ');
  if (!urgent && (bin === 'unclassified-code' || bin === 'kill' && args.includes('<dynamic>')))
    ownText.push('unknown process effect rule. Put local report code in a file and use tb suggest with --local-script');
  const git = gitOperation(words);
  const match = bin === 'git' ? [p, git.sub, ' ' + git.args.join(' ')] : null;
  // `git branch --show-current` reads the branch name. Other branch forms can change refs.
  if ((!urgent || match?.[1] === 'push') && process.env.TASK_ID && process.env.TASK_ID !== 'controller' && match && gitWrite.test(match[1]) &&
      !gitReadOnly(words) && !gitWorkingTreeOnly(words))
    ownText.push('local Git write rule. ' + (match[1] === 'add' ? '`tb git commit` stages every change itself, so run it without `git add`. ' : '') + (/^(?:merge|pull)$/.test(match[1]) ? 'to merge a base such as origin/main into your task branch without a rebase, run `tb git merge-from origin/main`. Otherwise, ' : '') + (attached.length
      ? `run \`tb git commit\`, \`tb git rebase\`, \`tb git merge-from\`, \`tb git repair\`, or \`tb git merge-request\` for Git writes. This task has attached worktrees: ${attached.map(s => s.name).join(', ')}. Select one with \`--worktree <name>\`. The main checkouts and other tasks' worktrees are outside this task's write scope`
      : process.env.TASK_WORKTREE
      ? 'run `tb git commit`, `tb git rebase`, `tb git merge-from`, `tb git repair`, or `tb git merge-request` for Git writes in a Taskboard task. To change another repository, run `tb scope request worktree --repo <main checkout> --base origin/<branch> --branch <new branch> --reason "<why>"` and then use `tb git commit --worktree <name>`'
      : 'this task has no worktree. Run `tb scope request worktree --repo <main checkout> --base origin/<branch> --branch <new branch> --reason "<why>"`, for example `tb scope request worktree --repo ~/code/app --base origin/master --branch task/fix-login --reason "Fix the login bug"`. Submit that request yourself. The card decides it. Then run `tb git commit`, `tb git rebase`, `tb git merge-from`, `tb git repair`, or `tb git merge-request` with `--worktree <name>`'));
  if (['pkill', 'killall'].includes(bin) && /server\/index|taskboard|\btsx\b|\bnode\b|\bnpx\b/i.test(args.join(' ')))
    reasons.push('pkill/killall by name can match the real Taskboard server, not only a test server');
  if (serverPid && bin === 'kill' && args.some(a => a === serverPid || a === '-' + serverPid))
    reasons.push(`process ${serverPid} is the running Taskboard server`);
  if (bin === 'tmux' && args.some(a => ['kill-server', 'kill-session'].includes(a)) && args[args.indexOf('-L') + 1] === socket)
    reasons.push(`tmux -L ${socket} holds the real agents and the controller`);
  if (bin === 'launchctl' && args.some(a => /^(bootout|unload|remove|kill|kickstart|stop)$/.test(a)) && args.some(a => /taskboard/i.test(a)))
    reasons.push('this stops the Taskboard login service');
  if ((runsShellScript(p, 'doctor') || bin === 'doctor') && args.includes('--repair'))
    reasons.push('the doctor repair loads or restarts the Taskboard login service; only the user runs it, from the Taskboard app or Terminal');
}
// A command that only reads files (cat, grep and similar, also joined with |) may name the release, rollback and restart
// scripts, so that a task can read them. It has no ; & $ ` ( ) { } < > or newline, so it cannot start another command.
const readOnly = !/--pre(?:[=\s]|$)/.test(cmd) && !/[;&`$<>(){}\n\r]/.test(cmd) && cmd.split('|').every(s => /^\s*(cat|head|tail|grep|egrep|fgrep|rg|wc|nl|ls|stat|file|diff)(\s|$)/.test(s));
if (readOnly) process.exit(0);
// The user approves one release for one task on the dashboard (tb release-request). The approval writes the permit
// release-permits/<task id>.json { taskId, ref, approvedAt, expiresAt } (server/release-permit.ts has the same
// RELEASE_REF). The guard deletes the permit when it lets the release command run, so one permit allows one command.
const RELEASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const RELEASE_FORMS = '`pnpm release` or `pnpm release --ref <branch, tag or commit>`, each also with `--no-switch` or as `pnpm run release`, alone on the command line (no ;, &&, ||, |, backticks, $( ), quotes, redirects or a second command)';
const releaseText = ref => ref ? `pnpm release --ref ${ref}` : 'pnpm release';
// { ref, noSwitch } for an accepted form of the release command (the options of scripts/release.mjs), or null
function releaseForm(c) {
  if (/[;&|`$<>(){}'"\\\n\r]/.test(c)) return null;
  const w = c.trim().split(/\s+/);
  if (w[0] !== 'pnpm') return null;
  let i = w[1] === 'run' ? 2 : 1;
  if (w[i++] !== 'release') return null;
  let ref = null, noSwitch = false;
  for (; i < w.length; i++) {
    if (w[i] === '--ref' && ref === null && RELEASE_REF.test(w[i + 1] || '')) ref = w[++i];
    else if (w[i] === '--no-switch' && !noSwitch) noSwitch = true;
    else return null;
  }
  return { ref, noSwitch };
}
const clock = ms => new Date(ms).toTimeString().slice(0, 8);
const STOP = 'Do not bypass this refusal. Report this call to the user. Continue the authorized local work and finish the report';
// '' when the release command may run (the permit is then deleted), otherwise the case and what to do
function releaseRefusal(taskId, now = Date.now()) {
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId) || taskId === 'controller')
    return `a Taskboard release runs only in a Taskboard task that has a release approval, and this session is not such a task. ${STOP}`;
  const file = join(tbDir, 'release-permits', taskId + '.json');
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch (e) {
    if (e?.code === 'ENOENT') return `this task (${taskId}) has no release approval. Run \`tb release-request\` (add \`--ref <branch>\` to release a branch), then wait for the user to approve the card on the dashboard. After the approval, run one of these forms: ${RELEASE_FORMS}`;
    return `the release approval file ${file} cannot be read (${e?.message || e}). ${STOP}`;
  }
  if (data?.taskId !== taskId) return `the release approval file ${file} names task ${data?.taskId}, not this task (${taskId}). ${STOP}`;
  const expiresAt = Number(data.expiresAt);
  if (!(expiresAt > now)) return `the release approval for this task expired at ${clock(expiresAt)} (${Math.round((now - expiresAt) / 1000)} s ago). Run \`tb release-request\` again only if the user still wants the release. ${STOP}`;
  const form = releaseForm(cmd);
  if (!form) return `this command is not an accepted form of the release command. The release approval for this task is valid until ${clock(expiresAt)} and is still unused. Accepted forms: ${RELEASE_FORMS}`;
  // a permit from a server that did not record the ref (no "ref" key) allows each accepted form
  if ('ref' in data && (data.ref ?? null) !== form.ref) return `the user approved \`${releaseText(data.ref ?? null)}\` (valid until ${clock(expiresAt)}, still unused), not \`${releaseText(form.ref)}\`. Run the approved command. For another ref, run \`tb release-request --ref <ref>\` and wait for a new approval`;
  try { unlinkSync(file); } catch (e) { return `the release approval file ${file} could not be deleted (${e?.message || e}), so it could allow a second release. ${STOP}`; }
  // a permit from a group manager's release card (server/manager-release.ts): record the run next to the card decisions
  if (Array.isArray(data.managerGroups)) try {
    appendFileSync(join(tbDir, 'approval-decisions.jsonl'), JSON.stringify({ at: new Date(now).toISOString(), event: 'manager-release-run', action: 'release', actor: taskId, ref: form.ref, noSwitch: form.noSwitch, groups: data.managerGroups, by: 'guard' }) + '\n');
  } catch { /* the release still runs: the permit was approved and is now used */ }
  return '';
}
// any package manager that runs the release or rollback script (also npm run release, yarn release), or the script file
const release = runsShellScript(cmd, 'release') || calls.some(w => runsScript(w, 'release'));
const rollback = runsShellScript(cmd, 'rollback') || calls.some(w => runsScript(w, 'rollback'));
// reasons that are complete without the text about stopping the server
// A push request or result may share the line with other commands (cd, | tail, 2>&1), which the rules above check on
// their own. The tb program must be the installed one: `tb` on PATH or ~/.taskboard/bin/tb, and the line must not
// change PATH or define a tb function or alias.
const tbPushCalls = calls.filter(w => w[0] === 'tb' && w[1] === 'git' && ['push-request', 'push-result'].includes(w[2]));
const installedTb = word => word === 'tb' || word === join(tbDir, 'bin', 'tb');
const rawTbPush = commandWords(cmd).commands.flatMap(w => {
  const i = w[0] === 'env' ? w.findIndex((x, j) => j > 0 && !x.startsWith('-') && !/^[A-Za-z_]\w*=/.test(x)) : commandStart(w);
  return i >= 0 && /(?:^|\/)tb$/.test(w[i] || '') && w[i + 1] === 'git' && ['push-request', 'push-result'].includes(w[i + 2]) ? [w[i]] : [];
});
const tbRedefined = /(?:^|[\s;&|(])PATH\+?=|(?:^|[\s;&|(])(?:function\s+tb\b|tb\s*\(\s*\)|alias\s+tb=)/.test(cmd);
if (tbPushCalls.length && (tbRedefined || rawTbPush.length !== tbPushCalls.length || !rawTbPush.every(installedTb)))
  ownText.push('command form rule. Run `tb git push-request …` or `tb git push-result …` alone on the command line, with no env, cd, variable or other command before or after it. This refusal is not a decision about the push. Do not ask the user about it. Run the command again in that form');
if (process.env.TASK_ID && calls.some(w => w[0] === 'git' && gitOperation(w).sub === 'push'))
  ownText.push('Git push rule. Use `tb git push-request` for pushes. A force push gets its own approval card');
if (calls.some(w => w[0] === 'gh' && w.some((a, i) => a === 'pr' && ['create', 'merge', 'ready'].includes(w[i + 1]))))
  ownText.push('pull request rule. Use `tb git pr-request`, `tb git pr-merge-request`, or `tb git pr-ready-request`');
// Only the server writes the urgent mode records and their audit log. A command that only reads them may run.
const urgentPaths = [join(tbDir, 'urgent'), join(tbDir, 'urgent-mode.jsonl')];
const urgentTarget = value => /^(?:~|\$HOME|\/Users\/[^/]+)\/\.taskboard\/urgent(?:\/|-mode|$)/.test(value) || urgentPaths.some(path => value === path || value.startsWith(path + '/'));
if (process.env.TASK_ID && !readOnly && calls.some(([bin, ...args]) =>
    ['cp', 'mv', 'rm', 'tee', 'touch', 'mkdir', 'install', 'rsync', 'truncate', 'chmod', 'chown', 'ln', 'write-file'].includes(bin) && args.some(urgentTarget) ||
    args.some((arg, i) => arg === '>' && urgentTarget(args[i + 1] || ''))))
  ownText.push(`only the user or the controller turns urgent mode on or off, with Taskboard (the dashboard or \`tb urgent\` in the controller). A task cannot change the urgent mode files. ${STOP}`);
if (release) { const why = releaseRefusal(process.env.TASK_ID || ''); if (why) ownText.push(`release approval rule. ${why}`); }
if (rollback) reasons.push('a Taskboard rollback needs the user to run it');
if (runsServerStop(cmd, tbDir)) reasons.push('only the user stops the running Taskboard server. Use pnpm sandbox stop for a sandbox');
// Only the user restarts Taskboard. The controller may run `tb restart`: it only puts an Approve card on the dashboard.
if (runsShellScript(cmd, 'restart') || calls.some(w => runsScript(w, 'restart')) || (process.env.TASK_ID !== 'controller' && calls.some(w => w[0] === 'tb' && w[1] === 'restart')))
  reasons.push('only the user restarts Taskboard, from the dashboard or a terminal');
// deleting or moving the real Taskboard's own folder (sandboxes live in the system temp folder instead)
if (calls.some(([bin, ...args]) => ['rm', 'mv', 'rsync'].includes(bin) && args.some(a => /^(~|\$HOME|\/Users\/[^/]+)\/\.taskboard(?:\/|$)/.test(a)))) reasons.push('this deletes or moves the real Taskboard\'s folder ~/.taskboard');
// whole command: any stop command that names the server's pid file, entry point, port or tmux socket, also through
// indirections such as kill $(cat ~/.taskboard/server.pid) or pgrep -f server/index | xargs kill. Paths of sandboxes
// and worktrees (taskboard-sandbox, taskboard-wt) are not the real server and are ignored.
{
  // tmux kill-server / kill-session are judged by the socket rule above; a bare "taskboard" (the repository folder
  // ~/taskboard) is not the server
  const c = calls.filter(w => ['kill', 'pkill', 'killall', 'pgrep', 'cat', 'lsof', 'fuser'].includes(w[0])).map(w => w.join(' ')).join(' ').replace(/taskboard-(sandbox|wt)[^\s'"]*/g, '');
  if (calls.some(w => ['kill', 'pkill', 'killall'].includes(w[0])) && /server\.pid|server[\\/\[\]]*index|index\.ts|\btsx\b|\.taskboard\b/i.test(c)) reasons.push('this stop command names the real Taskboard server');
}
// whole command: killing whatever listens on the real server's port (lsof -ti tcp:4317 | xargs kill, fuser -k)
const port = process.env.TASKBOARD_PORT || '4317';
if (calls.some(w => w[0] === 'kill' || w[0] === 'fuser' && w.includes('-k')) && calls.filter(w => ['kill', 'lsof', 'fuser'].includes(w[0])).some(w => new RegExp(`[:=\\s]${port}\\b`).test(w.join(' ')))) reasons.push(`port ${port} is the real Taskboard server`);
if (calls.some(productionWrite)) ownText.push('production write or deploy rule. This action needs a separate user decision. Use tb external request');
if (reasons.length || ownText.length) {
  const stops = [...new Set(reasons)];
  const reason = 'Blocked by Taskboard: ' + [...ownText.map(r => r + '.'), ...(stops.length ? [`Taskboard server protection. ${stops.join('. ')}. You are running inside Taskboard, so stopping it would cut off you and every other agent. ` +
      'To stop a test server, kill it by the process id you started it with (for example `... & PID=$!` and later `kill $PID`), or run `pnpm stop` with that server\'s TASKBOARD_DIR set. ' +
      'Test servers must use their own TASKBOARD_PORT, TASKBOARD_DIR, TASKBOARD_VAULT and TASKBOARD_TMUX_SOCKET (see CLAUDE.md in the Taskboard repository).'] : [])].join(' ') +
      ` ${urgent ? 'Urgent mode is on. The rules listed above still apply.' : 'Urgent mode is off.'} Refused call: ${JSON.stringify(cmd)}. Only this call was refused. Continue authorized local work. Finish the report.\nYou may continue:\n- File reads.\n- Source edits within your scope.\n- Local tests.\n- Reports.\nDo not bypass a protected operation. A task cannot approve a card.`;
  // One line for each denial, so that the user can review refused calls later (server/refusal-log.ts reads it).
  // TB_GUARD_NO_LOG: the server asks the guard about a text before it types it (server/controller-input.ts).
  if (process.env.TB_GUARD_NO_LOG !== '1') try {
    appendFileSync(join(tbDir, 'refusals.jsonl'), JSON.stringify({ at: new Date().toISOString(), source: 'guard', agent: agy ? 'antigravity' : process.env.TASK_AGENT || 'unknown',
      task: process.env.TASK_ID || '', rules: [...ownText.map(r => r.split('.')[0]), ...(stops.length ? ['Taskboard server protection'] : [])], command: cmd.slice(0, 2000) }) + '\n');
  } catch { /* the denial still applies */ }
  // agy: no output means "no decision" (the normal approval question follows); so we print only a denial
  process.stdout.write(JSON.stringify(agy ? { decision: 'deny', reason }
    : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}
process.exit(0);
