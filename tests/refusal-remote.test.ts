// Task 537: a refusal must not stop a task while the user is away from the dashboard. Covers:
//   - a shell command that the agent's own permission check refused becomes a permit card at once (events.ts
//     recordCommandRefusal with the permitter from index.ts), and no refused-command card waits for a dismiss
//   - a call that cannot be a permit (a tb command, an MCP tool) still makes the refused-command card
//   - a permit card with payload.manual never gets an automatic approval (shared/permission-policy.ts)
//   - the refusal log (server/refusal-log.ts) and its summary
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-refusal-remote-')));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_PORT = '4399';
mkdirSync(process.env.TASKBOARD_DIR, { recursive: true });
writeFileSync(join(process.env.TASKBOARD_DIR, 'machine.json'), JSON.stringify({ controller: { autostart: false } }));
const store = await import('../server/store.ts');
const events = await import('../server/events.ts');
const approvals = await import('../server/approvals.ts');
const refusalLog = await import('../server/refusal-log.ts');
const { cardNeedsManual } = await import('../shared/permission-policy.ts');
after(() => rmSync(root, { recursive: true, force: true }));

const work = join(root, 'work'); mkdirSync(work, { recursive: true });
let num = 700;
const task = (agent: 'claude' | 'codex') => {
  const n = ++num;
  return store.create({ id: `t-${n}`, num: n, title: `Task ${n}`, agent, status: 'working', cwd: work, folder: work, session: `task-${n}`, desc: '' });
};
const refusalCards = (actor: string) => approvals.all().filter(a => a.actor === actor && a.action === 'tool-refusal');

test('a refused shell command becomes a permit card, with no refused-command card and a notice in the inbox', () => {
  const t = task('codex');
  const calls: string[] = [];
  events.setRefusalPermitter((x, refusal, source) => { calls.push(`${x.id} ${refusal.command} ${source}`); return 'permit-1234'; });
  events.recordCommandRefusal(t, { id: 'call-1', command: 'ls -la', cwd: work, reason: 'rejected by auto-review' }, 'Codex');
  assert.deepEqual(calls, [`${t.id} ls -la Codex`]);
  assert.equal(refusalCards(t.id).length, 0);
  assert.notEqual(store.get(t.id)!.status, 'needs-you');
  const inbox = join(store.taskDir(t.id), 'inbox');
  const notice = readdirSync(inbox).find(f => f.startsWith('refusal-'));
  assert.ok(notice);
  assert.match(readFileSync(join(inbox, notice!), 'utf8'), /tb permit result permit-1234 --wait/);
  const logged = refusalLog.read(Date.now() - 60_000).find(e => e.task === t.id);
  assert.equal(logged?.source, 'agent');
  assert.equal(logged?.outcome, 'permit permit-1234');
});

test('a call that cannot be a permit still makes the refused-command card and the needs-you status', () => {
  const t = task('claude');
  let called = false;
  events.setRefusalPermitter(() => { called = true; return 'unused'; });
  events.recordCommandRefusal(t, { id: 'toolu_tb', command: 'tb send 230 "hello"', reason: 'Undermining Oversight' }, 'Claude Code auto mode');
  events.recordCommandRefusal(t, { id: 'toolu_mcp', command: 'mcp__task-browser__navigate_page', toolName: 'mcp__task-browser__navigate_page', reason: 'x' }, 'Claude Code auto mode');
  assert.equal(called, false);
  // one open refused-command card for each task: the second refusal updates it
  assert.equal(refusalCards(t.id).length, 1);
  assert.equal((refusalCards(t.id)[0].payload as { id: string }).id, 'toolu_mcp');
  assert.equal(store.get(t.id)!.status, 'needs-you');
});

test('when the permit cannot be made, the refused-command card is the fallback', () => {
  const t = task('codex');
  events.setRefusalPermitter(() => { throw new Error('This task already has a pending permit.'); });
  events.recordCommandRefusal(t, { id: 'call-2', command: 'ls', cwd: work, reason: 'rejected by auto-review' }, 'Codex');
  assert.equal(refusalCards(t.id).length, 1);
  assert.equal(refusalCards(t.id)[0].payload && (refusalCards(t.id)[0].payload as { canPermit?: boolean }).canPermit, true);
});

test('a permit card marked manual never gets an automatic approval', () => {
  assert.equal(cardNeedsManual({ action: 'permit', payload: { permitId: 'p' } }), false);
  assert.equal(cardNeedsManual({ action: 'permit', payload: { permitId: 'p', manual: 'Taskboard could not classify a process call.' } }), true);
  assert.equal(cardNeedsManual({ action: 'external', payload: { permitId: 'p', manual: 'x' } }), true);
});

test('the refusal log keeps entries in order and groups them by source and rule', () => {
  const file = join(root, 'refusals-test.jsonl');
  refusalLog.record({ source: 'guard', task: 'a', rules: ['unknown process effect rule'], command: 'x' }, file);
  refusalLog.record({ source: 'guard', task: 'b', rules: ['unknown process effect rule'] }, file);
  refusalLog.record({ source: 'permit', task: 'a', rules: ['cwd-overlaps-other-worktree'] }, file);
  assert.ok(existsSync(file));
  const entries = refusalLog.read(Date.now() - 60_000, file);
  assert.equal(entries.length, 3);
  assert.deepEqual(refusalLog.summary(entries)[0], { source: 'guard', rule: 'unknown process effect rule', count: 2, tasks: 2 });
  assert.equal(refusalLog.read(Date.now() + 60_000, file).length, 0);
});

test('a refused line with a tb command after other commands gets the hint to run tb alone', () => {
  const t = task('claude');
  events.setRefusalPermitter(() => undefined);
  events.recordCommandRefusal(t, { id: 'toolu_line', command: 'D=/tmp/x; tb permit run-request key --reason "r" --risk "r" --command "bash a.sh"', reason: 'Undermining Oversight' }, 'Claude Code auto mode');
  const inbox = join(store.taskDir(t.id), 'inbox');
  const note = readdirSync(inbox).find(f => f.startsWith('refusal-'));
  assert.ok(note);
  assert.match(readFileSync(join(inbox, note!), 'utf8'), /Run the tb command alone/);
  const u = task('claude');
  events.recordCommandRefusal(u, { id: 'toolu_alone', command: 'tb send 230 "x"', reason: 'Undermining Oversight' }, 'Claude Code auto mode');
  assert.equal(existsSync(join(store.taskDir(u.id), 'inbox')) && readdirSync(join(store.taskDir(u.id), 'inbox')).some(f => f.startsWith('refusal-')), false);
});
