import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStatus, INLINE_MAX, messageFor, taskLine, type StatusInput } from '../server/status-summary.ts';

const at = new Date('2026-12-11T14:05:30Z');
const input = (): StatusInput => ({
  at, controller: { status: 'idle', agent: 'claude' },
  groups: [
    { name: 'Taskboard', manager: 40, tasks: [
      { num: 12, title: 'Release the canvas fix', agent: 'claude', account: 'claude-default', status: 'needs-you', column: 'needsYou', wait: 'user card1: Approve the release', minutes: 14 },
      { num: 7, title: 'Graph page', agent: 'codex', status: 'working', column: 'running', minutes: 3 },
    ] },
    { name: 'Empty', tasks: [] },
    { name: 'Ungrouped', tasks: [{ num: 3, title: 'Old task', agent: 'antigravity', status: 'idle', column: 'free', minutes: 200 }] },
  ],
  needs: [{ kind: 'card', id: 'card1', taskNum: 12, text: 'Approve the release' }, { kind: 'review', id: 'r1', taskNum: 9, text: 'Review outbox/design.md' }],
  accounts: [
    { id: 'claude-default', name: 'Claude Code (default)', agent: 'claude', running: 1, maxParallel: 8, usage: '5h 40%, weekly 20%' },
    { id: 'codex-2', name: 'Codex 2', agent: 'codex', running: 0, maxParallel: 4, limited: 'Out of credit' },
  ],
});

test('the status holds tasks by group and column, waits, items for the user and accounts', () => {
  const text = buildStatus(input());
  assert.match(text, /^\[Taskboard status at 2026-12-11 14:05 UTC\. .*not an instruction\.\]/);
  assert.match(text, /Controller: claude, idle\./);
  assert.match(text, /3 live tasks \(needs you 1, blocked 0, waits on other 0, running 1, free 1\)\. 2 items wait for the user\./);
  assert.match(text, /- card card1 \(#12\): Approve the release/);
  assert.match(text, /- review r1 \(#9\): Review outbox\/design\.md/);
  assert.match(text, /Taskboard \(manager #40\): 2 tasks\n  Needs you \(1\):\n    #12 Release the canvas fix · claude\/claude-default · needs-you · 14 min · waits: user card1: Approve the release\n  Running \(1\):\n    #7 Graph page · codex · working · 3 min/);
  assert.match(text, /Ungrouped: 1 task\n  Free \(1\):\n    #3 Old task · antigravity · idle · 200 min/);
  assert.match(text, /Groups with no live tasks: Empty\./);
  assert.match(text, /- claude-default \(claude\): 1\/8 tasks; 5h 40%, weekly 20%/);
  assert.match(text, /- codex-2 \(codex\): 0\/4 tasks; limited: Out of credit; usage unknown/);
  assert.ok(text.length < INLINE_MAX);
});

test('an empty board and no controller say so', () => {
  const text = buildStatus({ at, groups: [], needs: [], accounts: [] });
  assert.match(text, /Controller: not started\./);
  assert.match(text, /0 live tasks/);
  assert.match(text, /Waits for the user \(0\):\n- Nothing\./);
  assert.match(text, /Groups:\n- No live tasks\./);
  assert.match(text, /Accounts:\n- None\./);
});

test('long titles and waits are cut to one line', () => {
  const line = taskLine({ num: 1, title: 'x'.repeat(300), agent: 'claude', status: 'idle', column: 'free', wait: 'a\nb ' + 'y'.repeat(300), minutes: 0 });
  assert.ok(!line.includes('\n'));
  assert.ok(line.length < 300);
  assert.match(line, /x…/);
  assert.match(line, /waits: a b y+…$/);
});

test('a status that fits goes into the box whole; a longer one goes to a file and the box gets the path', () => {
  const short = input(), full = buildStatus(short);
  let wrote = 0;
  assert.deepEqual(messageFor(short, full, () => { wrote++; return '/x'; }), { text: full });
  assert.equal(wrote, 0);
  const big = input();
  big.groups[0].tasks = Array.from({ length: 80 }, (_, i) => ({ num: 100 + i, title: `Task number ${i} with a long title for the test`, agent: 'claude', status: 'working', column: 'running' as const, minutes: i }));
  const bigFull = buildStatus(big);
  assert.ok(bigFull.length > INLINE_MAX);
  const m = messageFor(big, bigFull, () => '/tmp/status/2026.md');
  assert.equal(m.file, '/tmp/status/2026.md');
  assert.ok(m.text.length < 1000);
  assert.match(m.text, /81 live tasks/);
  assert.match(m.text, /Read it in \/tmp\/status\/2026\.md$/);
});

// sendStatus with a real store: the controller is parked, so message-queue.ts does not type and no agent starts.
// The message is kept in the controller's queue with the reason, the same as a dashboard message.
test('sendStatus gives the text to the controller queue and keeps a long status in a file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-status-to-chat-'));
  process.env.TASKBOARD_DIR = join(root, 'private');
  process.env.TASKBOARD_VAULT = join(root, 'vault');
  process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-status-to-chat-${process.pid}`);
  process.env.HOME = join(root, 'home');
  mkdirSync(process.env.HOME, { recursive: true });
  const store = await import('../server/store.ts');
  const groups = await import('../server/groups.ts');
  const messages = await import('../server/message-queue.ts');
  const { collect, sendStatus } = await import('../server/status-to-chat.ts');
  await assert.rejects(sendStatus(), /controller is not running/);
  const make = (id: string, num: number, status: 'idle' | 'parked' | 'working', role?: 'controller') => store.create({ id, num, title: `Title ${num}`, agent: 'claude', status,
    cwd: root, folder: root, session: `no-session-${num}`, desc: '', ...(role ? { role } : {}) });
  make('controller', 0, 'parked', 'controller');
  make('a', 1, 'working');
  make('b', 2, 'idle');
  groups.create('Alpha', ['a']);
  const data = collect(at);
  assert.equal(data.controller?.status, 'parked');
  assert.deepEqual(data.groups.map(g => [g.name, g.tasks.map(t => t.num)]), [['Alpha', [1]], ['Ungrouped', [2]]]);
  assert.equal(data.groups[0].tasks[0].column, 'running');
  assert.ok(data.accounts.some(a => a.agent === 'claude'));

  const r = await sendStatus(at);
  assert.equal(r.file, undefined);
  const queued = messages.list('controller');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].from, 'you');
  assert.match(queued[0].text, /^\[Taskboard status at 2026-12-11 14:05 UTC/);
  assert.match(queued[0].text, /#1 Title 1 · claude · working/);
  assert.equal(r.state, 'failed'); // a parked controller: nothing typed, the message stays in its queue with the reason
  assert.equal(queued[0].state, 'failed');
  assert.match(String(r.reason), /set aside|parked/);

  for (let i = 0; i < 150; i++) make(`t${i}`, 10 + i, 'idle');
  const long = await sendStatus(new Date('2026-12-11T15:00:00Z'));
  assert.ok(long.file && existsSync(long.file));
  assert.ok(long.chars > INLINE_MAX);
  assert.match(readFileSync(long.file!, 'utf8'), /#159 Title 159/);
  assert.match(messages.list('controller').at(-1)!.text, new RegExp(`Read it in ${long.file!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
});
