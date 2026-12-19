import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

// Task 510: Claude Code compacts an idle conversation and writes the summary as a user record. Taskboard took it for a
// prompt, so tasks 379 and 302 showed a stall every hour. A scratch Taskboard (own port, folders and tmux socket)
// follows tasks whose sessions show a screen that does not change.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-agent-stall-')));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
const socket = process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-agent-stall-${process.pid}`);
mkdirSync(process.env.TASKBOARD_DIR);
writeFileSync(join(root, 'state', 'machine.json'), JSON.stringify({ name: 'agent-stall-test', controller: { autostart: false, remoteControl: false }, permissions: { controllerNeedsApproval: false, agentsNeedApproval: false, trustWorkspaces: false, autoReview: false } }));
const bin = join(root, 'bin'); mkdirSync(bin);
for (const name of ['claude', 'codex', 'agy']) { writeFileSync(join(bin, name), `#!/bin/sh\n[ "$1" = auth ] && echo '{"loggedIn":true}' || echo 'Logged in using ChatGPT'\n`); chmodSync(join(bin, name), 0o755); }
const store = await import('../server/store.ts');
const { TOKEN_FILE } = await import('../server/config.ts');

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const old = iso(Date.now() - 3600000);
const path = (id: string) => join(root, `${id}.jsonl`);
const write = (id: string, ...lines: string[]) => writeFileSync(path(id), lines.join('\n') + '\n');
const prompt = JSON.stringify({ type: 'user', timestamp: old, message: { role: 'user', content: 'run the tests' } });
const reply = JSON.stringify({ type: 'assistant', timestamp: old, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } });
const toolCall = (at: string) => JSON.stringify({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'ls' } }] } });
const summary = (at: string) => JSON.stringify({ type: 'user', isCompactSummary: true, timestamp: at, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } });
function add(id: string, num: number, status: store.Status, extra: Partial<store.Task> = {}) {
  store.create({ id, num, title: id, agent: 'claude', status, cwd: root, folder: root, session: `tbs-${id}`, desc: '', account: 'claude-default', transcript: path(id), ...extra });
  execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', `tbs-${id}`, '-x', '120', '-y', '30', `printf '> '; exec sleep 600`]);
}
// the turn ended: idle when the server starts, with a summary newer than the status
write('idle', prompt, reply, summary(iso(Date.now() + 1000))); add('idle', 1, 'idle');
// the wrong states that an earlier release left: "working" after a false stall, and a false stall
write('again', prompt, reply, summary(old)); add('again', 2, 'working', { statusSource: 'Activity again at 00:29 after the stall.' });
write('flagged', prompt, reply, summary(old)); add('flagged', 3, 'stopped', { stopReason: 'Stalled: no activity (inferred)', agentError: { kind: 'stalled', text: 'No change', source: 'stall', phase: 'stopped', since: iso(), seen: iso(), count: 1 } });
// the agent is in the middle of a turn and waits for the model, without and with a compaction
write('hung', prompt); add('hung', 4, 'working');
write('midturn', prompt, summary(old)); add('midturn', 5, 'working');

test('an idle task is not a stall after a compaction or a new file time; an agent that waits for the model is', { timeout: 120000 }, async () => {
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>(done => probe.close(() => done()));
  const url = `http://127.0.0.1:${port}`;
  // never the real server: the variables of a Taskboard session that point tb at it are removed
  const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^TB_/.test(k)));
  const env = { ...own, PATH: `${bin}:${process.env.PATH}`, TASKBOARD_PORT: String(port), TASKBOARD_MACHINE_NAME: 'agent-stall-test', TASKBOARD_ERROR_SCREEN_MS: '500', TASKBOARD_STALL_MS: '3000' };
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', d => output += d); child.stderr.on('data', d => output += d);
  const headers = { 'x-taskboard-token': readFileSync(TOKEN_FILE, 'utf8').trim() };
  const get = async (id: string) => (await (await fetch(`${url}/api/tasks`, { headers })).json()).find((t: any) => t.id === id);
  const until = async (what: string, fn: () => Promise<boolean>, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn().catch(() => false)) return; await new Promise(r => setTimeout(r, 200)); }
    assert.fail(`timed out: ${what}\n${output.slice(-3000)}`);
  };
  const idle = async (id: string) => {
    const t = await get(id);
    assert.equal(t.status, 'idle', id); assert.equal(t.agentError, undefined, id); assert.equal(t.stopReason, undefined, id);
    assert.doesNotMatch(store.readLog(id), /Stalled|shows activity again|Waiting: The user/, id);
  };
  try {
    // a real stall is flagged, also after a compaction in the middle of the turn, and asks the user to look
    for (const id of ['hung', 'midturn']) {
      await until(`${id} stalls`, async () => (await get(id)).agentError?.kind === 'stalled');
      assert.equal((await get(id)).status, 'stopped');
      assert.match(store.readLog(id), /Did: Stalled[\s\S]*Waiting: The user: look at the terminal/);
    }
    // the turn ended: no flag, and the wrong states of an earlier release are cleared
    await until('the wrong states are cleared', async () => (await get('again')).status === 'idle' && (await get('flagged')).status === 'idle');
    for (const id of ['idle', 'again', 'flagged']) await idle(id);

    // A new file time without a new record is not activity; a new record is. The status check goes through the tasks
    // in order, so when it has seen the new record of "midturn", it has also seen the new file times of the others.
    for (const id of ['hung', 'idle', 'again', 'flagged']) utimesSync(path(id), new Date(), new Date());
    write('midturn', prompt, summary(old), toolCall(iso()));
    await until('the stalled agent works again', async () => (await get('midturn')).status === 'working');
    assert.match(store.readLog('midturn'), /shows activity again/);
    for (const id of ['idle', 'again', 'flagged']) await idle(id);
    assert.equal((await get('hung')).agentError?.kind, 'stalled');
    assert.doesNotMatch(store.readLog('hung'), /shows activity again/);
  } finally {
    child.kill('SIGTERM');
    if (child.exitCode === null) await once(child, 'exit');
    try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }); } catch { /* already gone */ }
  }
});
