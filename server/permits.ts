import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { TB_DIR, VAULT, TASKS_DIR, GUARD_SCRIPT, PORT } from './config.ts';
import type { Task } from './store.ts';
import * as store from './store.ts';
import * as machine from './machine.ts';
import * as taskGit from './task-git.ts';
import { scopeHint } from './task-git.ts';
import { taskWorktrees, worktreeScopes } from './scopes.ts';
import * as procs from './task-procs.ts';
import * as approvals from './approvals.ts';
import * as urgent from './urgent.ts';
import { gitOperation, gitReadOnly, pathArguments, productionWrite, runsScript } from './hooks/script-command.mjs';
import { inspectJavaScript, inspectPython, inspectShell } from './script-inspection.ts';
import { localScriptEnvironment, localScriptExecution, localScriptSource } from './local-script.ts';

export type StepState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type PermitState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'denied' | 'expired' | 'unknown';
export interface PermitStep {
  command: string; argv: string[]; cwd: string; timeoutSeconds: number; network: boolean;
  env?: Record<string, string>; envPaths?: Record<string, string>; unsetEnv?: string[]; reviewRule?: string;
  scriptHash?: string;
  // the script has a process call that Taskboard could not classify: only the user, or the controller on the user's
  // request, decides the permit (manualReason)
  unclassified?: string;
  localScript?: boolean;
  state: StepState; startedAt?: string; finishedAt?: string; exitCode?: number | null; signal?: string | null;
  outputTail?: string; error?: string;
}
export interface Permit {
  id: string; taskId: string; taskNum: number; agent: string; reason: string; refusalId?: string;
  approvalId?: string;
  createdAt: string; expiresAt: string; state: PermitState; stepHash: string; riskFlags: string[];
  steps: PermitStep[]; approvedBy?: approvals.Decider['by']; approvalRule?: string; riskClass?: 'low' | 'high'; controllerRequestText?: string; statedRisk?: string;
  decidedAt?: string; decisionComment?: string; startedAt?: string; finishedAt?: string; error?: string;
  supervised?: { name: string };
  // the task cancelled its own pending request (withdraw below)
  withdrawnAt?: string;
}
export interface StepInput { command: string; cwd?: string; timeoutSeconds?: number; network?: boolean; localScript?: boolean; continueOnFailure?: boolean; env?: Record<string, string>; unsetEnv?: string[] }
export interface PermitDiagnostic { rule: string; cwd: string; conflictingWorktree?: string; conflictingTask?: string; protectedPath?: string; correction: string }
export class PermitValidationError extends Error {
  constructor(message: string, public diagnostic?: PermitDiagnostic) {
    super(message + ' Only this permit request failed. Continue authorized local work and finish the report.');
  }
}

const pathSettings = new Set(['GH_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'CLOUDSDK_CONFIG', 'GOOGLE_APPLICATION_CREDENTIALS']);
const cloudSettings = new Set(['AWS_PROFILE', 'AWS_REGION']);
const removableSettings = new Set(['GH_TOKEN', 'GITHUB_TOKEN']);
const quoteCommand = (argv: string[]) => argv.map(a => `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(' ');

// Values enter the record only after their names and syntax pass these checks.
export function commandSettings(input: StepInput): { command: string; argv: string[]; env?: Record<string, string>; unsetEnv?: string[]; reviewRule?: string } {
  const argv = parseCommand(input.command);
  const env: Record<string, string> = {};
  const unsetEnv: string[] = [];
  if (input.env !== undefined && (!input.env || Array.isArray(input.env) || typeof input.env !== 'object')) throw new Error('Use an object for nonsecret environment settings.');
  const add = (name: string, value: unknown) => {
    if (!pathSettings.has(name) && !cloudSettings.has(name)) throw new Error('Only GH_CONFIG_DIR, GIT_CONFIG_GLOBAL, CLOUDSDK_CONFIG, GOOGLE_APPLICATION_CREDENTIALS, AWS_PROFILE, and AWS_REGION can be set. Secret values cannot enter a card.');
    if (cloudSettings.has(name)) {
      const syntax = name === 'AWS_PROFILE' ? /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/ : /^[a-z]{2}(?:-[a-z]+)+-[0-9]{1,2}$/;
      if (typeof value !== 'string' || value.length > 128 || !syntax.test(value) || /\s/.test(value) || redactOutput(value) !== value || /(?:AKIA|ASIA)[A-Z0-9]{16}/.test(value))
        throw new Error('AWS_PROFILE must be a nonsecret profile name. AWS_REGION must be a region name. Use at most 128 characters.');
    } else if (typeof value !== 'string' || !isAbsolute(value) || value.length > 500 || !/^\/[A-Za-z0-9_ .\/-]+$/.test(value) || redactOutput(value) !== value) {
      throw new Error('Environment settings must contain an absolute nonsecret path under 500 characters.');
    }
    if (Object.hasOwn(env, name)) throw new Error('Set each environment name once.');
    env[name] = value;
  };
  for (const [name, value] of Object.entries(input.env || {})) add(name, value);
  const remove = (name: unknown) => {
    if (typeof name !== 'string' || !removableSettings.has(name)) throw new Error('Only GH_TOKEN and GITHUB_TOKEN can be removed from the environment.');
    if (!unsetEnv.includes(name)) unsetEnv.push(name);
  };
  if (input.unsetEnv !== undefined && !Array.isArray(input.unsetEnv)) throw new Error('Use a list of environment names to remove.');
  for (const name of input.unsetEnv || []) remove(name);
  let reviewRule: string | undefined;
  if (['env', '/usr/bin/env', '/bin/env'].includes(argv[0])) {
    argv.shift();
    while (argv.length) {
      if (argv[0] === '-u' || argv[0] === '--unset') { argv.shift(); remove(argv.shift()); continue; }
      const assignment = argv[0].match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
      if (assignment) { argv.shift(); add(assignment[1], assignment[2]); continue; }
      if (argv[0] === '--') argv.shift();
      break;
    }
    if (!argv.length || argv[0].startsWith('-') || argv[0].split('/').pop() === 'env') throw new Error('Give one executable after the supported environment settings.');
    reviewRule = 'environment-values-in-command';
  }
  // Check the executable again after removing env. Relative executables stay forbidden.
  const command = reviewRule ? quoteCommand(argv) : input.command;
  parseCommand(command);
  return { command, argv, ...(Object.keys(env).length ? { env: Object.fromEntries(Object.entries(env).sort()) } : {}),
    ...(unsetEnv.length ? { unsetEnv: unsetEnv.sort() } : {}), ...(reviewRule ? { reviewRule } : {}) };
}

function stepHash(taskId: string, steps: PermitStep[]): string {
  return createHash('sha256').update(JSON.stringify({ taskId, steps: steps.map(s => {
    const fields: unknown[] = [s.command, s.cwd, s.timeoutSeconds, s.network, s.scriptHash];
    if (s.localScript) fields.push({ localScript: true });
    if (s.env || s.unsetEnv) fields.push(s.env || {}, s.unsetEnv || [], s.envPaths || {});
    return fields;
  }) })).digest('hex');
}

export function stepEnvironment(step: PermitStep, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base, ...step.env, ...step.envPaths };
  for (const name of step.unsetEnv || []) delete env[name];
  return env;
}

export function settingsDetail(step: Pick<PermitStep, 'env' | 'envPaths' | 'unsetEnv' | 'reviewRule' | 'localScript'>): string {
  return [
    ...(step.localScript ? ['Local Node script: reads task source and report data. Writes only the task outbox. No network, child processes, or process signals.'] : []),
    ...Object.entries(step.env || {}).map(([name, value]) => `Set ${name}: ${value}${step.envPaths?.[name] && step.envPaths[name] !== value ? `\nResolved path: ${step.envPaths[name]}` : ''}`),
    ...(step.unsetEnv || []).map(name => `Remove ${name} from the child environment.`),
    ...(step.reviewRule ? [`Rule: ${step.reviewRule}. Only named nonsecret settings moved to separate fields. Approval runs this exact command once.`] : []),
  ].join('\n');
}
const DIR = join(TB_DIR, 'permits');
const records = new Map<string, Permit>();
const listeners = new Set<(p: Permit) => void>();
const now = () => new Date().toISOString();
const inside = (root: string, path: string) => path === root || (!relative(root, path).startsWith('..' + sep) && relative(root, path) !== '..' && !isAbsolute(relative(root, path)));
const taskControlFiles = ['pending-prompt.txt', 'message-queue.json', 'text-recovery.json', 'delivery-limit.json', 'queued-messages', 'ask.json', 'answer-history.json', 'procs.json', 'workspace-stage.json'];
// A working directory can contain tasks. A command path cannot name their parent.
function unsafeRoot(root: string, ownTaskFolder?: string, allowTasksParent = false): string | undefined {
  const installation = realpathSync(TB_DIR), tasks = realpathSync(TASKS_DIR);
  if (inside(root, installation) || inside(installation, root)) return installation;
  if (inside(root, tasks) && (!allowTasksParent || root === tasks)) return tasks;
  const control = ownTaskFolder && taskControlFiles.map(name => realTarget(join(ownTaskFolder, name))).find(path => inside(path, root));
  if (control) return control;
  if (inside(tasks, root) && (!ownTaskFolder || !inside(ownTaskFolder, root))) {
    return join(tasks, relative(tasks, root).split(sep)[0]);
  }
}
function checkTaskboardPath(path: string, ownTaskFolder?: string, allowTasksParent = false, correction?: string) {
  const protectedPath = unsafeRoot(path, ownTaskFolder, allowTasksParent);
  if (!protectedPath) return;
  const diagnostic = { rule: 'protected-taskboard-path', cwd: path, protectedPath,
    correction: correction || 'Use --cwd with an ordinary project folder or this task’s output folder. Use command and environment paths outside the protected path.' };
  throw new PermitValidationError(`The folder or path ${path} overlaps protected Taskboard files. Protected path: ${protectedPath}. ${diagnostic.correction}`, diagnostic);
}
export function taskFolderWarning(folder: string): string | undefined {
  const path = realTarget(resolve(folder)), tasks = realpathSync(TASKS_DIR);
  if (!inside(path, tasks)) return;
  return `Folder ${path} contains the tasks folder ${tasks}. Use a project child folder for narrower access. Permits still protect Taskboard control files and other tasks. Commands that target the tasks folder or its parents are refused.`;
}

const file = (id: string) => join(DIR, id + '.json');
const save = (p: Permit) => {
  mkdirSync(DIR, { recursive: true });
  const tmp = join(DIR, `.${p.id}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(p, null, 2), { mode: 0o600 });
  renameSync(tmp, file(p.id));
  for (const fn of listeners) fn(p);
};
export const onChange = (fn: (p: Permit) => void) => { listeners.add(fn); return () => listeners.delete(fn); };
export function load() {
  mkdirSync(DIR, { recursive: true });
  for (const name of readdirSync(DIR)) {
    if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
    try {
      const p = JSON.parse(readFileSync(join(DIR, name), 'utf8')) as Permit;
      if (p.state === 'running' && !p.supervised) { p.state = 'unknown'; p.error = 'Taskboard restarted during execution. Check effects before asking again.'; p.finishedAt = now(); save(p); }
      if (p.state === 'pending' && p.supervised) { p.state = 'expired'; p.error = 'Taskboard restarted before approval. Nothing ran.'; p.finishedAt = now(); save(p); }
      records.set(p.id, p);
    } catch { /* skip a damaged record */ }
  }
}
export const get = (id: string) => records.get(id);
export const all = () => [...records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
export function attachApproval(p: Permit, approvalId: string) { p.approvalId = approvalId; save(p); }

// A command is one executable and its arguments. A shell never interprets it.
export function parseCommand(command: string): string[] {
  if (typeof command !== 'string' || !command.trim() || command.length > 2000 || /[\r\n\0]/.test(command)) throw new Error('Give one command line under 2000 characters.');
  const args: string[] = []; let value = '', quote = '', active = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) { quote = ''; continue; }
      if (c === '\\' && quote === '"' && i + 1 < command.length) { value += command[++i]; continue; }
      value += c; continue;
    }
    if (c === '"' || c === "'") { quote = c; active = true; continue; }
    if (/\s/.test(c)) { if (active) { args.push(value); value = ''; active = false; } continue; }
    if (/[;&|`$<>(){}\[\]*?!#\\]/.test(c)) throw new Error('Shell syntax is not allowed in a permit command.');
    value += c; active = true;
  }
  if (quote) throw new Error('Close the quoted argument.');
  if (active) args.push(value);
  if (!args.length || args.length > 64) throw new Error('Give one executable and at most 63 arguments.');
  if (args[0].includes('/') && !isAbsolute(args[0])) throw new Error('Use an absolute executable path or a name on PATH.');
  return args;
}

function allowedTaskGit(argv: string[]): boolean {
  if (argv[0] !== 'git') return false;
  if (argv.length === 2 && /^(status|diff|log|show)$/.test(argv[1])) return true;
  if (argv.length === 3 && argv[1] === 'add' && argv[2] === '-A') return true;
  if (argv.length === 4 && argv[1] === 'commit' && argv[2] === '-m' && argv[3].length <= 200) return true;
  if (argv.length === 3 && argv[1] === 'rebase' && /^(master|--abort|--continue)$/.test(argv[2])) return true;
  return false;
}
function allowedSharedGit(argv: string[], task: Task): boolean {
  return argv[0] === 'git' && !!task.worktree && !!task.branch && (
    (argv.length === 3 && argv[1] === 'merge' && (argv[2] === '--abort' || argv[2] === task.branch)) ||
    (argv.length === 4 && argv[1] === 'merge' && argv[2] === '--no-ff' && argv[3] === task.branch));
}
function hardRule(argv: string[], task?: Task, localScript = false, cwd?: string, approvedExternal = false) {
  const bin = argv[0].split('/').pop() || '';
  const text = argv.join(' ');
  if (redactOutput(text) !== text) throw new Error('The command contains a secret value. Use a file or a credential store instead.');
  if (/^mcp__[^\s/]+$/.test(argv[0])) throw new Error('An MCP tool call cannot run from a shell permit. Do not retry this command. Use an allowed path or ask the user to do this step.');
  if (/^(sudo|su|ssh|scp|sftp|vi|vim|nano|less|more|top|htop)$/.test(bin) || (/^(bash|sh|zsh|python|python3|node)$/.test(bin) && argv.includes('-i'))) throw new Error('Interactive commands cannot run from a permit.');
  if (/^(bash|sh|zsh|python|python3|node)$/.test(bin) && argv.some(a => /^(?:-c|-e|--eval|--command)$/.test(a))) throw new Error('Put interpreter code in a script file before requesting a permit.');
  if (bin === 'tb' || bin === 'taskboard') throw new Error('A permit cannot run another Taskboard command.');
  if (bin === 'git' && /^(add|commit|rebase|merge|reset|checkout|switch|push|pull|cherry-pick|revert|worktree|update-ref|stash|branch|tag)$/.test(gitOperation(argv).sub || '') && !gitReadOnly(argv) && !allowedTaskGit(argv) && !(task && allowedSharedGit(argv, task)))
    throw new Error(argv.includes('worktree') || (task && !task.worktree)
      ? `Use the task Git commands for changes to Git refs. A permit cannot create a worktree. ${scopeHint}`
      : 'Use the task Git commands for changes to Git refs.');
  if (bin === 'git' && gitOperation(argv).sub === 'push' || bin === 'gh' && argv.some(a => ['repo', 'pr', 'api'].includes(a))) throw new Error(bin === 'gh' && argv.includes('create')
    ? 'A GitHub write needs a separate user decision. To open a pull request from your branch, run tb git pr-request.'
    : bin === 'gh' && argv.includes('merge')
      ? 'A GitHub write needs a separate user decision. To merge a pull request at a reviewed head, run tb git pr-merge-request.'
      : bin === 'gh' && argv.includes('ready')
        ? 'A GitHub write needs a separate user decision. To mark a draft pull request ready for review, run tb git pr-ready-request.'
      : 'A GitHub write needs a separate user decision.');
  const operationRoots = [cwd, task?.cwd, ...(task ? worktreeScopes(task).map(s => s.path) : [])].filter((path): path is string => !!path);
  const taskboardRoots = operationRoots.filter(root => {
    try { return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name === 'taskboard'; } catch { return false; }
  });
  const protectedLocal = localScript && bin === 'node' && argv.length === 2 && cwd &&
    taskboardRoots.some(root => ['release', 'rollback', 'restart', 'stop'].some(name =>
      realTarget(resolve(cwd, argv[1])) === realTarget(resolve(root, 'scripts', name + '.mjs'))));
  if (protectedLocal) throw new Error('A protected Taskboard operation needs its own user decision.');
  const localFile = localScript && bin === 'node' && argv.length === 2 && cwd;
  if (!localFile && (runsScript(argv, 'release') || runsScript(argv, 'rollback'))) throw new Error('A release or rollback needs its own rule.');
  if (!localFile && runsScript(argv, 'restart')) throw new Error('A restart of Taskboard needs the user.');
  if (!localFile && runsScript(argv, 'stop')) throw new Error('Stopping Taskboard needs its own user decision.');
  if (['pkill', 'killall', 'launchctl'].includes(bin)) throw new Error('This process command is outside permit scope.');
  if (!approvedExternal && productionWrite([bin, ...argv.slice(1)])) throw new Error('Production write or deploy rule. This rule applies in urgent mode. The action needs its own user decision. Use tb external request.');
  if (argv.some(a => /(^|\/)\.env(?:\.|$)|\.(?:pem|key|p8|p12|pfx)$/.test(a))) throw new Error('A suggestion cannot display a credential file.');
  if (bin === 'env' && argv.some(a => /^[A-Za-z_][A-Za-z0-9_]*=/.test(a))) throw new Error('Do not place environment values in the command card.');
  if (bin === 'security' && argv.includes('-p')) throw new Error('Do not place a keychain password in the command card.');
}
export function redactOutput(value: string): string {
  let safe = value;
  for (const [name, secret] of Object.entries(process.env)) if (!pathSettings.has(name) && /(?:TOKEN|PASSWORD|SECRET|API_KEY|CREDENTIAL)/i.test(name) && secret && secret.length >= 6)
    safe = safe.split(secret).join('[redacted]');
  return safe.replace(/(https?:\/\/)[^/@\s]+@/g, '$1[redacted]@')
    .replace(/\b(password|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\b(?:ghp_|gho_|github_pat_|glpat-|sk-)[A-Za-z0-9_-]{12,}\b/g, '[redacted token]');
}
function risk(argv: string[], cwd: string, task: Task, network: boolean): string[] {
  const flags: string[] = [];
  const bin = argv[0].split('/').pop() || '';
  if (network) flags.push('Uses network');
  if (/^(rm|rmdir|unlink|find)$/.test(bin)) flags.push('Deletes files');
  if (/^(git|hg)$/.test(bin) && /^(rebase|reset|commit|merge)$/.test(argv[1] || '')) flags.push('Changes Git history');
  if (!inside(realpathSync(task.cwd), cwd) && !inside(realpathSync(join(VAULT, 'tasks', task.id)), cwd)) flags.push('Touches a user allowed folder');
  if (!/^(pwd|rg|ls|cat|head|tail|wc|echo|true|false|test|stat|find)$/.test(bin)) flags.push('Unknown effect');
  if (!/^(pwd|rg|ls|cat|head|tail|wc|echo|true|false|test|stat)$/.test(bin)) flags.push('Writes in task paths');
  return flags;
}
// Interpreter options before the script file: options without a value, and options that take the next word.
const INTERPRETER_OPTIONS: Record<string, { flags: string[]; values: string[] }> = {
  python: { flags: ['-B', '-u', '-O', '-OO', '-I', '-E', '-s', '-S', '-q', '-b', '-bb', '-d', '-v', '-R', '-P'], values: ['-X', '-W'] },
  sh: { flags: ['-e', '-x', '-u', '-v', '-ex', '-eu', '-eux', '-xe'], values: ['-o'] },
};
// The script file that an interpreter command runs (python3 -B x.py gives x.py), or undefined
export function scriptArgument(argv: string[]): string | undefined {
  const bin = argv[0].split('/').pop() || '';
  if (/\.(sh|py|js|mjs)$/.test(argv[0]) && !/^(bash|sh|zsh|python[0-9.]*|node)$/.test(bin)) return argv[0];
  if (!/^(bash|sh|zsh|python[0-9.]*|node)$/.test(bin)) return;
  const options = bin.startsWith('python') ? INTERPRETER_OPTIONS.python : bin === 'node' ? { flags: [], values: [] } : INTERPRETER_OPTIONS.sh;
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) {
    if (options.flags.includes(argv[i])) i++;
    else if (options.values.includes(argv[i])) i += 2;
    else return;
  }
  return argv[i];
}
// The reason why Taskboard could not classify a process call in a script: such a permit needs a decision by the user
// (or by the controller on the user's request). It never refused the request, and the Permissions setting skips it.
const UNCLASSIFIED = /cannot classify a command|could not be checked|constructs a process command|needs a separate review/;
function scriptHash(argv: string[], cwd: string, roots: string[], otherWorktrees: ReturnType<typeof taskWorktrees>, taskId: string, localScript = false): { hash: string; unclassified?: string } | undefined {
  const bin = argv[0].split('/').pop() || '';
  const name = scriptArgument(argv);
  if (!name || name.startsWith('-')) return;
  const target = isAbsolute(name) ? name : join(cwd, name);
  const missing = 'The script file must exist when you request the permit.';
  let real: string, content: Buffer;
  try { real = realpathSync(target); } catch { throw new Error(missing); }
  if (!roots.some(root => inside(root, real))) throw new Error(`The script file is outside this task. Copy it into one of these folders and request again: ${[...new Set(roots)].join(', ')}.`);
  try { content = readFileSync(real); } catch { throw new Error(missing); }
  let unclassified: string | undefined;
  if (!localScript) {
    const inspect = bin === 'node' || /\.(mjs|cjs|js)$/.test(real) ? inspectJavaScript
      : /^python[0-9.]*$/.test(bin) || /\.py$/.test(real) ? inspectPython : inspectShell;
    // Check the current task mode both at request time and before execution.
    const source = content.toString('utf8'), allow = urgent.active(taskId);
    let paths: string[];
    try { paths = inspect(source, cwd, allow); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (allow || !UNCLASSIFIED.test(message)) throw error;
      // The protected operation rules still apply to every call that can be classified.
      paths = inspect(source, cwd, true);
      unclassified = `Taskboard could not classify a process call in ${name}. The user decides this permit.`;
    }
    checkWorktreeAccess(paths, dirname(real), otherWorktrees);
  }
  return { hash: createHash('sha256').update(content).digest('hex'), ...(unclassified ? { unclassified } : {}) };
}
// Resolve an existing parent as well, so a new output file below a symlink gets the same check.
function realTarget(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return resolve(realTarget(parent), path.slice(parent.length + (parent === '/' ? 0 : 1)));
}
function checkTaskboardAccess(argv: string[], cwd: string, ownTaskFolder: string) {
  for (const arg of argv) {
    const value = arg.startsWith('-') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
    if (value.startsWith('-') || value.includes('://') || !value) continue;
    checkTaskboardPath(realTarget(resolve(cwd, value)), ownTaskFolder);
  }
}
function checkWorktreeAccess(argv: string[], cwd: string, others: ReturnType<typeof taskWorktrees>, task?: Task) {
  const conflict = others.find(other => inside(cwd, other.path) || inside(other.path, cwd));
  if (conflict) {
    const correction = task && worktreeScopes(task).length
      ? `Use --cwd with this task's attached worktree: ${worktreeScopes(task).map(s => s.path).join(' or ')}. Run tb scope to inspect the attached worktrees.`
      : `Use --cwd with a folder that does not overlap another task's worktree. Use tb scope request worktree to attach a worktree.`;
    const diagnostic = { rule: 'cwd-overlaps-other-worktree', cwd, conflictingWorktree: conflict.path, conflictingTask: conflict.label, correction };
    throw new PermitValidationError(`The working directory overlaps another task worktree. Resolved cwd: ${cwd}. Conflict: ${conflict.label} (${conflict.path}). Rule: ${diagnostic.rule}. This rule applies in urgent mode. ${correction}`, diagnostic);
  }
  for (const arg of argv) {
    // Options may contain a path after '='. Other arguments can be relative to cwd.
    const value = arg.startsWith('-') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
    if (value.startsWith('-') || value.includes('://') || !value) continue;
    const target = isAbsolute(value) ? value : resolve(cwd, value);
    const path = realTarget(target);
    const owner = others.find(other => inside(other.path, path));
    if (owner) throw new Error(`Worktree access rule. This rule applies in urgent mode. The command accesses another task worktree. Conflict: ${owner.label} (${owner.path}).`);
  }
}
export function validate(task: Task, inputs: StepInput[], externalRequest = false): { steps: PermitStep[]; riskFlags: string[] } {
  try { return validateSteps(task, inputs, externalRequest); }
  catch (error) {
    if (error instanceof PermitValidationError) throw error;
    throw new PermitValidationError(redactOutput(error instanceof Error ? error.message : String(error)));
  }
}
function validateSteps(task: Task, inputs: StepInput[], externalRequest = false): { steps: PermitStep[]; riskFlags: string[] } {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 8) throw new Error('Give one through eight steps.');
  if (task.role === 'controller') throw new Error('The controller cannot request a permit for itself.');
  const ownTaskFolder = join(realpathSync(TASKS_DIR), task.id);
  // A task folder symlink must not grant access to another task or to the installation.
  const actualTaskFolder = realpathSync(store.taskDir(task.id));
  if (actualTaskFolder !== ownTaskFolder) {
    const correction = 'Restore this task’s own directory in place of the symlink before requesting a permit.';
    throw new PermitValidationError(`The task folder ${ownTaskFolder} resolves to protected Taskboard files at ${actualTaskFolder}. ${correction}`,
      { rule: 'protected-taskboard-path', cwd: ownTaskFolder, protectedPath: actualTaskFolder, correction });
  }
  const roots = [task.cwd, ownTaskFolder, ...worktreeScopes(task).map(s => s.path), ...machine.get().permitFolders].filter(existsSync).map(p => realpathSync(p));
  checkTaskboardPath(realpathSync(task.cwd), ownTaskFolder, true, 'Choose a task folder outside the protected path. A project folder or a worktree is allowed.');
  for (const folder of machine.get().permitFolders) {
    if (!existsSync(folder)) throw new Error(`Extra permit folder ${folder} does not exist. Remove or correct it in Settings.`);
    checkTaskboardPath(realpathSync(folder), undefined, false, 'Remove or replace this extra permit folder in Settings.');
  }
  const otherWorktrees = taskWorktrees().filter(w => w.task.id !== task.id && existsSync(w.path));
  const steps = inputs.map(input => {
    if (input.continueOnFailure) throw new Error('Steps must stop after a failure.');
    const settings = commandSettings(input);
    const { argv } = settings;
    const requested = input.cwd || task.cwd;
    if (!isAbsolute(requested)) throw new Error('A working directory must be absolute.');
    const cwd = realpathSync(requested);
    hardRule(argv, task, input.localScript, cwd, externalRequest);
    checkTaskboardPath(cwd, ownTaskFolder, true);
    checkTaskboardAccess(pathArguments(argv), cwd, ownTaskFolder);
    checkWorktreeAccess(pathArguments(argv), cwd, otherWorktrees, task);
    const envPaths: Record<string, string> = {};
    for (const [name, value] of Object.entries(settings.env || {})) {
      if (!pathSettings.has(name)) continue;
      const path = realTarget(value);
      checkTaskboardPath(path, ownTaskFolder);
      const owner = otherWorktrees.find(other => path !== other.path && inside(path, other.path));
      if (owner) throw new Error(`Worktree access rule. This rule applies in urgent mode. An environment path contains another task worktree. Conflict: ${owner.label} (${owner.path}).`);
      checkWorktreeAccess([path], cwd, otherWorktrees, task);
      envPaths[name] = path;
    }
    if (argv[0] === 'git' && allowedTaskGit(argv) && (!task.worktree || !task.branch || cwd !== realpathSync(task.cwd))) throw new Error('Git commands need this task’s own worktree branch.');
    if (argv[0] === 'git' && allowedSharedGit(argv, task) && cwd !== realpathSync(task.folder)) throw new Error('The merge command needs the task’s shared checkout.');
    const timeoutSeconds = input.timeoutSeconds ?? 30;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 120) throw new Error('A step timeout must be 1 through 120 seconds.');
    if (input.localScript !== undefined && typeof input.localScript !== 'boolean') throw new Error('localScript must be a boolean.');
    if (input.localScript) {
      if (input.network || settings.env || settings.unsetEnv) throw new Error('Local scripts cannot use network access or environment settings.');
      localScriptExecution(argv, cwd, ownTaskFolder);
      try { localScriptSource(readFileSync(resolve(cwd, argv[1]), 'utf8')); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
    const script = scriptHash(argv, cwd, [...roots, cwd], otherWorktrees, task.id, input.localScript);
    return { ...settings, ...(settings.env ? { envPaths } : {}), ...(input.localScript ? { localScript: true } : {}), cwd, timeoutSeconds, network: input.network === true, scriptHash: script?.hash, ...(script?.unclassified ? { unclassified: script.unclassified } : {}), state: 'pending' as const };
  });
  if (steps.reduce((sum, s) => sum + s.timeoutSeconds, 0) > 300) throw new Error('The sequence exceeds five minutes.');
  return { steps, riskFlags: [...new Set([...steps.flatMap(s => risk(s.argv, s.cwd, task, s.network)), ...(steps.some(s => s.unclassified) ? ['Unclassified process call'] : [])])] };
}
// Why this permit needs a person's decision and not the Permissions setting, or undefined
export const manualReason = (p: Pick<Permit, 'steps'>) => p.steps.find(s => s.unclassified)?.unclassified;
export function canPermitRefusal(task: Task, refusal: { command: string; cwd?: string; toolName?: string }): boolean {
  if (refusal.toolName && refusal.toolName !== 'Bash') return false;
  try { validate(task, [{ command: refusal.command, cwd: refusal.cwd || task.cwd }]); return true; }
  catch { return false; }
}
export function requestLimitBlock(createdAt: string[], limits: machine.PermitRequestLimits, at = Date.now()): string | undefined {
  if (!limits.enabled) return;
  const windows = [
    { ms: 600000, max: limits.tenMinutes, label: '10 minutes' },
    { ms: 86400000, max: limits.day, label: '24 hours' },
  ];
  const full = windows.flatMap(window => {
    const recent = createdAt.map(Date.parse).filter(time => Number.isFinite(time) && time > at - window.ms && time <= at).sort((a, b) => a - b);
    return recent.length >= window.max ? [{ label: window.label, count: recent.length, max: window.max, next: recent[recent.length - window.max] + window.ms }] : [];
  });
  if (!full.length) return;
  const details = full.map(window => `${window.label} (${window.count}/${window.max})`).join(' and ');
  return `This task has reached its permit request limit for ${details}. The next request can be made at ${new Date(Math.max(...full.map(window => window.next))).toISOString()}.`;
}
export function request(task: Task, reason: string, inputs: StepInput[], refusalId?: string, statedRisk = '', externalRequest = false): Permit {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000) throw new Error('Give a reason under 1000 characters.');
  if (typeof statedRisk !== 'string' || statedRisk.length > 500) throw new Error('Keep the risk under 500 characters.');
  const recent = all().filter(p => p.taskId === task.id);
  // urgent mode (server/urgent.ts) turns off both limits
  if (!urgent.active(task.id)) {
    if (recent.some(p => ['pending', 'running'].includes(p.state))) throw new Error('Pending permit limit. Urgent mode is off. This task already has a pending permit.');
    const limitBlock = requestLimitBlock(recent.map(p => p.createdAt), machine.get().permitRequestLimits);
    if (limitBlock) throw new Error(`Permit rate limit. Urgent mode is off. ${limitBlock}`);
  }
  const { steps, riskFlags } = validate(task, inputs, externalRequest);
  const id = randomUUID();
  const p: Permit = { id, taskId: task.id, taskNum: task.num, agent: task.agent, reason: redactOutput(reason.trim()), refusalId,
    createdAt: now(), expiresAt: steps.some(s => s.env || s.unsetEnv || s.reviewRule) ? new Date(Date.now() + 15 * 60_000).toISOString() : '',
    state: 'pending', stepHash: stepHash(task.id, steps), riskFlags, steps, statedRisk: redactOutput(statedRisk.trim()), riskClass: classify(steps, task) };
  records.set(id, p); save(p); return p;
}
export function expire(p: Permit) {
  if (p.state !== 'pending' || !p.expiresAt || Date.parse(p.expiresAt) > Date.now()) return false;
  p.state = 'expired'; p.finishedAt = now();
  p.steps.forEach(s => s.state = 'cancelled'); save(p); return true;
}
export function requestSupervised(task: Task, name: string, reason: string, command: string, cwd: string, network: boolean, statedRisk: string, settings: Pick<StepInput, 'env' | 'unsetEnv'> = {}): Permit {
  procs.checkName(name);
  if (name.length > 24) throw new Error('Use a run name with at most 24 characters.');
  if (!statedRisk.trim()) throw new Error('Describe the risk before asking for an approved run.');
  const p = request(task, reason, [{ command, cwd, network, ...settings }], undefined, statedRisk);
  if (!p.steps[0].scriptHash) { cancel(p, 'A supervised command must name an existing script file.'); throw new Error('A supervised command must name an existing script file.'); }
  p.supervised = { name: `permit-${p.id.slice(0, 8)}-${name}` };
  p.expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  save(p); return p;
}
export async function runSupervised(p: Permit, task: Task, starter: typeof procs.start = procs.start, env: Record<string, string> = { PATH: process.env.PATH || '/usr/bin:/bin' }): Promise<Permit> {
  if (!p.supervised || p.state !== 'pending' || expire(p)) return p;
  const card = p.approvalId ? approvals.get(p.approvalId) : undefined;
  if (card?.state !== 'running' || !card.decidedBy || !['user', 'urgent', 'permissions', 'manager'].includes(card.decidedBy.by) || card.actor !== task.id) throw new Error('The user has not approved this run.');
  if (p.taskId !== task.id || task.status === 'archived') throw new Error('The task cannot start this run.');
  const step = p.steps[0];
  try {
    const checked = validate(task, [step]).steps[0];
    const hash = stepHash(task.id, [checked]);
    if (hash !== p.stepHash || checked.scriptHash !== step.scriptHash) throw new Error('The approved command, folder, or script changed.');
    if (JSON.stringify(checked.argv) !== JSON.stringify(step.argv)) throw new Error('The approved arguments changed.');
    checkPersonDecided([checked], card.decidedBy.by);
    await guard(task, step);
    p.state = 'running'; p.approvedBy = card.decidedBy.by; p.approvalRule = approvalRule(card.decidedBy.by); p.decidedAt = now(); p.startedAt = now();
    step.state = 'running'; step.startedAt = p.startedAt; save(p);
    const argv = [...(step.unsetEnv?.length ? ['env', ...step.unsetEnv.flatMap(name => ['-u', name])] : []), ...step.argv];
    const command = argv.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ');
    await starter(procs.taskOwner(task, stepEnvironment(step, env) as Record<string, string>), {
      name: p.supervised.name, command, cwd: step.cwd, startedBy: 'user', permitId: p.id,
    });
  } catch (e) {
    p.state = 'failed'; p.error = e instanceof Error ? e.message : String(e);
    step.state = step.state === 'running' ? 'failed' : 'cancelled'; step.error = p.error;
    p.finishedAt = now(); step.finishedAt = p.finishedAt; save(p);
  }
  return p;
}
export function syncSupervised(p: Permit, proc?: procs.Proc, output = ''): Permit {
  if (!p.supervised || p.state !== 'running') return p;
  if (!proc && p.startedAt && Date.now() - Date.parse(p.startedAt) < 10_000) return p;
  if (!proc) { p.state = 'unknown'; p.error = 'No process record exists after approval. Check the script effects before requesting another run.'; }
  else if (proc.state === 'running' || proc.state === 'starting') return p;
  else if (proc.state === 'exited') {
    p.state = proc.exitCode === undefined ? 'unknown' : proc.exitCode === 0 ? 'succeeded' : 'failed';
    p.steps[0].exitCode = proc.exitCode;
    if (proc.exitCode === undefined) p.error = 'The process ended without an exit code. Check the script effects before requesting another run.';
  }
  else if (proc.state === 'stopped' && !proc.stopNote?.includes('tmux window is gone')) { p.state = 'cancelled'; p.error = proc.stopNote || 'The run was stopped.'; }
  else { p.state = 'unknown'; p.error = `The process ${proc.state}. Check cleanup and script effects before requesting another run.`; }
  p.finishedAt = proc?.ended || now();
  p.steps[0].state = p.state === 'succeeded' ? 'succeeded' : 'failed';
  p.steps[0].finishedAt = p.finishedAt;
  p.steps[0].outputTail = redactOutput(output.slice(-65536));
  save(p); return p;
}
// End a pending permit without a decision, for example because its task was archived. Nothing runs.
export function cancel(p: Permit, reason: string) {
  if (expire(p) || p.state !== 'pending') return false;
  p.state = 'expired'; p.error = reason; p.steps.forEach(s => s.state = 'cancelled'); p.finishedAt = now(); save(p); return true;
}
// A pending permit whose approval card is missing or closed can never run: only the card runs it, and the task cannot
// request another permit while this one is pending (request above). This happens when Taskboard restarts before a
// decision: approvals.ts marks the pending card expired, but the permit record stays pending. index.ts calls this at
// startup and every 5 seconds. A pending or running card keeps its permit (a running card starts its permit itself).
// A running permit is not changed. Nothing runs. Returns the permits that it expired.
export function closeOrphans(cardOf: (id: string) => { state: string; result?: string } | undefined): Permit[] {
  const closed: Permit[] = [];
  for (const p of records.values()) {
    if (p.state !== 'pending' || expire(p)) continue;
    const card = p.approvalId ? cardOf(p.approvalId) : undefined;
    if (card && (card.state === 'pending' || card.state === 'running')) continue;
    const why = !p.approvalId ? 'This permit has no approval card.'
      : !card ? `Its approval card ${p.approvalId} no longer exists.`
      : `Its approval card ${p.approvalId} closed without a decision on the permit (${card.state}${card.result ? `: ${card.result}` : ''}).`;
    p.state = 'expired'; p.error = `${why} The steps were cancelled and did not run. Request a new permit if you still need it.`;
    p.steps.forEach(s => s.state = 'cancelled'); p.finishedAt = now(); save(p); closed.push(p);
  }
  return closed;
}
// The task that requested a pending permit cancels it. Nothing runs. index.ts closes the card (card-close.ts).
export function withdraw(p: Permit, taskId: string, reason: string): Permit {
  if (p.taskId !== taskId) throw new Error('A task can withdraw only its own permit.');
  if (expire(p)) return p;
  if (p.state !== 'pending') throw new Error(`Permit ${p.id} is ${p.state}. Only a pending permit can be withdrawn.`);
  if (typeof reason !== 'string' || reason.length > 500) throw new Error('Keep the reason under 500 characters.');
  const text = redactOutput(reason.trim());
  p.state = 'cancelled'; p.withdrawnAt = now(); p.finishedAt = p.withdrawnAt;
  p.error = `Task #${p.taskNum} withdrew this permit before a decision${text ? `: ${text}` : '.'}`;
  p.steps.forEach(s => s.state = 'cancelled'); save(p); return p;
}
export function deny(p: Permit, comment: string) {
  if (expire(p) || p.state !== 'pending') return p;
  p.state = 'denied'; p.decidedAt = now(); p.decisionComment = redactOutput(comment.slice(0, 2000));
  p.steps.forEach(s => s.state = 'cancelled'); p.finishedAt = now(); save(p); return p;
}
// The user undid the denial on the card (approvals.undo): the permit waits again. Nothing ran, so each step is pending.
export function reopen(p: Permit) {
  if (p.state !== 'denied') return false;
  p.state = 'pending'; p.decidedAt = undefined; p.decisionComment = undefined; p.finishedAt = undefined;
  p.steps.forEach(s => s.state = 'pending'); save(p); return true;
}
export function controllerRule(p: Permit, task: Task, readOnly: boolean): string | undefined {
  if (!readOnly || p.taskId !== task.id || p.state !== 'pending' || expire(p)) return;
  if (p.riskClass !== 'low' || classify(p.steps, task) !== 'low') return;
  return 'low-risk commands';
}
export const controllerAllowed = (p: Permit, task: Task, enabled: boolean) => !!controllerRule(p, task, enabled);
export function explicitControllerRequest(transcript: string | undefined, agent: string, words: string, p: Permit): boolean {
  if (!transcript || !words.trim() || words.length > 2000 || !/\b(approve|run)\b/i.test(words)) return false;
  if (/\b(no|not|don't|do not|never|deny|reject|cancel|wait)\b/i.test(words)) return false;
  if (!p.steps.every(s => words.includes(p.id) || (!s.env && !s.unsetEnv && words.includes(s.command)))) return false;
  return userWrote(transcript, agent, words);
}
// True when one user message in the controller transcript is exactly these words. Text that a tool returned, a task
// log or a mail is not a user message, so it does not count.
export const userWrote = (transcript: string | undefined, agent: string, words: string): boolean => userWroteCount(transcript, agent, words) > 0;
// Text that a program typed into the chat. The CLI records it as a user message, but the user did not write it:
// - a message from a task or a notice (message-queue.ts marks each one that goes to the controller)
// - an inbox notice (docs.ts), a comment or browser notice, a status report (status-summary.ts)
// - a tag of the CLI, for example <task-notification> or <bash-stdout>
const PROGRAM_TEXT = /^\s*(\[(Message|Stopped by|Taskboard)\b|New files? in your Taskboard inbox\b|Review comments on \S|The user (commented on the document|finished in the browser)\b|<[a-z])/i;
export type UserRows = (text: string) => string;
// How many user messages in the controller transcript are exactly these words. `same` prepares both texts for the
// comparison (group-request.ts ignores quote marks around the whole message).
export function userWroteCount(transcript: string | undefined, agent: string, words: string, same: UserRows = s => s.trim(), max = 2000): number {
  if (!transcript || !words.trim() || words.length > max) return 0;
  let content = '';
  let count = 0;
  try { content = readFileSync(transcript, 'utf8').slice(-4 * 1024 * 1024); } catch { return 0; }
  for (const line of content.split('\n')) {
    let row: any; try { row = JSON.parse(line); } catch { continue; }
    let message = '';
    if (agent === 'claude' && row.type === 'user' && !row.isMeta && !row.isSidechain && !row.isCompactSummary && (!row.origin?.kind || row.origin.kind === 'human')) {
      const c = row.message?.content;
      message = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x?.type === 'text').map(x => x.text).join('\n') : '';
    } else if (agent === 'codex' && row.type === 'response_item' && row.payload?.type === 'message' && row.payload.role === 'user') {
      message = (row.payload.content || []).filter((x: any) => x.type === 'input_text').map((x: any) => x.text).join('\n');
    } else if (agent === 'antigravity' && row.type === 'USER_INPUT') {
      message = typeof row.content === 'string' ? row.content : Array.isArray(row.content) ? row.content.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n') : '';
    }
    if (!PROGRAM_TEXT.test(message) && same(message) === same(words)) count++;
  }
  return count;
}
export function notice(p: Permit): string {
  const comment = (p.decisionComment ? ` User comment: ${p.decisionComment}.` : '') + (p.error && !p.decisionComment ? ` Reason: ${p.error}` : '');
  const result = p.steps.map((s, i) => `Step ${i + 1}: ${s.state}, exit ${s.exitCode ?? 'none'}.`).join(' ');
  return `Suggestion ${p.id} ${p.state}.${comment} ${result} ${p.supervised ? `Read the process log with tb proc logs ${p.supervised.name}.` : 'Read the last 200 output lines in your inbox.'}`;
}
export function classify(steps: PermitStep[], task: Task): 'low' | 'high' {
  const read = /^(pwd|rg|ls|cat|head|tail|wc|stat|echo|true|false|test)$/;
  if (steps.some(s => /(?:^|[^a-z])prod(?:uction)?(?:[^a-z]|$)|keychain|credential|secret|password|(?:^|[\s/])(?:hosts\.yml|tokens?)(?:$|[\s/.])/i.test(s.command + ' ' + s.cwd + ' ' + Object.values(s.env || {}).join(' ') + ' ' + Object.values(s.envPaths || {}).join(' ')) || s.argv.some(a => /^--(?:pre|pre-glob|exec|pager|ext-diff)/.test(a)))) return 'high';
  if (steps.some(s => ![task.cwd, ...worktreeScopes(task).map(w => w.path)].some(root => inside(realpathSync(root), s.cwd)))) return 'high';
  if (steps.some(s => s.env && Object.keys(s.env).some(name => name !== 'GH_CONFIG_DIR'))) return 'high';
  if (steps.every(s => !s.network && read.test(s.argv[0].split('/').pop() || ''))) return 'low';
  if (task.worktree && task.branch && steps.every(s => s.cwd === realpathSync(task.cwd) && allowedTaskGit(s.argv) && !s.network)) return 'low';
  return 'high';
}

async function guard(task: Task, step: PermitStep, approvedExternal = false) {
  hardRule(step.argv, task, step.localScript, step.cwd, approvedExternal);
  // The local runtime enforces effects. A script name cannot grant any process or network access.
  if (step.localScript) return;
  // The matching external card supplies the production decision. Other hard rules still apply.
  if (approvedExternal && productionWrite(step.argv)) return;
  const result = spawnSync(process.execPath, [GUARD_SCRIPT], { input: JSON.stringify({ tool_input: { command: step.command } }), encoding: 'utf8',
    env: { ...process.env, TASK_ID: task.id, TASK_WORKTREE: task.worktree ? task.cwd : '', TASKBOARD_DIR: TB_DIR, TASKBOARD_PORT: String(PORT) } });
  if (result.status !== 0) throw new Error(result.stderr || 'The Taskboard guard failed.');
  if (result.stdout.trim()) {
    let reason = result.stdout;
    try { reason = JSON.parse(result.stdout).hookSpecificOutput?.permissionDecisionReason || reason; } catch { /* keep the guard output */ }
    if (!(step.argv[0] === 'git' && (allowedTaskGit(step.argv) || allowedSharedGit(step.argv, task)) && reason.includes('run `tb git'))) throw new Error(reason);
  }
}
// A script with an unclassified process call runs only after a person's decision: the user on the dashboard, or the
// controller with the user's own words. Urgent mode allows it, as before (the inspection then reports no such call).
function checkPersonDecided(steps: PermitStep[], by: approvals.Decider['by']) {
  const reason = steps.find(s => s.unclassified)?.unclassified;
  if (reason && by !== 'user' && by !== 'controller') throw new Error(`${reason} An automatic approval cannot run it.`);
}
const approvalRule = (by: approvals.Decider['by'], riskClass?: string) => by === 'manager' ? 'group delegation' : by === 'permissions' ? 'Permissions setting' : by === 'urgent' ? 'urgent mode' : by === 'user' ? 'dashboard Run' : riskClass === 'low' ? 'low-risk command' : 'explicit user request';
export async function run(p: Permit, task: Task, by: approvals.Decider['by'], comment = '', controllerRequestText = '', executor: typeof execute = execute) {
  if (expire(p) || p.state !== 'pending') return p;
  if (p.taskId !== task.id) throw new Error('The task changed.');
  const card = p.approvalId && approvals.get(p.approvalId);
  const approvedExternal = !!(card && card.action === 'external' && card.actor === task.id && card.state === 'running' &&
    (card.payload as { permitId?: string })?.permitId === p.id);
  let approvedSteps: PermitStep[];
  try {
    const { steps } = validate(task, p.steps, approvedExternal);
    approvedSteps = steps;
    const hash = stepHash(task.id, steps);
    if (hash !== p.stepHash) throw new Error('The approved steps changed.');
    if (steps.some((s, i) => JSON.stringify(s.argv) !== JSON.stringify(p.steps[i].argv))) throw new Error('The approved arguments changed.');
    checkPersonDecided(steps, by);
  } catch (e) {
    p.state = 'failed'; p.error = e instanceof Error ? e.message : String(e);
    p.steps.forEach(s => s.state = 'cancelled'); p.finishedAt = now(); save(p); return p;
  }
  p.state = 'running'; p.approvedBy = by; p.decidedAt = now(); p.decisionComment = redactOutput(comment.slice(0, 2000));
  p.approvalRule = approvalRule(by, p.riskClass);
  if (by === 'controller') p.controllerRequestText = redactOutput(controllerRequestText.slice(0, 2000));
  p.startedAt = now(); save(p);
  for (let i = 0; i < p.steps.length; i++) {
    const step = p.steps[i];
    try {
      const checked = validate(task, [step], approvedExternal).steps[0];
      if (stepHash(task.id, [checked]) !== stepHash(task.id, [approvedSteps[i]]) || JSON.stringify(checked.argv) !== JSON.stringify(step.argv))
        throw new Error('The command, settings, working directory, or script changed after approval.');
      if (step.argv[0] === 'git' && allowedTaskGit(step.argv)) await taskGit.mergeStateForSource(task, true);
      if (allowedSharedGit(step.argv, task)) {
        const branch = spawnSync('git', ['branch', '--show-current'], { cwd: step.cwd, encoding: 'utf8' });
        if (branch.status !== 0 || branch.stdout.trim() !== 'master') throw new Error('The shared checkout is no longer on master.');
      }
      await guard(task, step, approvedExternal);
      step.state = 'running'; step.startedAt = now(); save(p);
      const result = await executor(task, step);
      step.exitCode = result.code; step.signal = result.signal; step.outputTail = redactOutput(result.output.split('\n').slice(-200).join('\n').slice(-65536));
      step.state = result.code === 0 ? 'succeeded' : 'failed';
      if (result.error) step.error = result.error;
    } catch (e) { step.state = 'failed'; step.error = e instanceof Error ? e.message : String(e); }
    step.finishedAt = now(); save(p);
    if (step.state === 'failed') {
      p.state = 'failed'; p.error = `Step ${i + 1} failed: ${step.error || (step.signal ? `signal ${step.signal}` : `exit ${step.exitCode}`)}`;
      p.steps.slice(i + 1).forEach(s => s.state = 'cancelled'); break;
    }
  }
  if (p.state === 'running') p.state = 'succeeded';
  p.finishedAt = now(); save(p); return p;
}

async function execute(task: Task, step: PermitStep): Promise<{ code: number | null; signal: string | null; output: string; error?: string }> {
  const local = step.localScript && localScriptExecution(step.argv, step.cwd, store.taskDir(task.id));
  const env = stepEnvironment(step, { ...process.env, TASK_ID: task.id });
  return new Promise(resolveResult => {
    const child = spawn(local ? local.bin : step.argv[0], local ? local.args : step.argv.slice(1),
      { cwd: step.cwd, env: local ? localScriptEnvironment(env) : env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let output = '', done = false, timedOut = false;
    const finish = (code: number | null, signal: string | null, error?: string) => {
      if (done) return; done = true; clearTimeout(timer);
      resolveResult({ code, signal, output: output.slice(-65536), error: timedOut ? 'Step timed out.' : error });
    };
    const append = (data: Buffer) => { output = (output + data.toString()).slice(-65536); };
    child.stdout.on('data', append); child.stderr.on('data', append);
    child.on('error', e => finish(null, null, e.message));
    child.on('close', (code, signal) => finish(code, signal));
    const timer = setTimeout(() => { timedOut = true; if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } } }, step.timeoutSeconds * 1000);
  });
}
