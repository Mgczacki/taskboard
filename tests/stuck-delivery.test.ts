// Task 26: a message stayed stuck after "A dashboard terminal sent a key while Taskboard typed the message". The
// cleanup watcher compared the last key time with the time of the record, so one key (a focus report from a click on
// the dashboard) made it wait forever. These tests use a fake screen and fake keys (as delivery-watch.test.ts does).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { DeliverIO } from '../server/deliver-text.ts';
import type { PromptAgent } from '../server/type-command.ts';

process.env.TASKBOARD_TMUX_SOCKET = `tb-stuck-delivery-${process.pid}`;
const root = mkdtempSync(join(tmpdir(), 'tb-stuck-delivery-'));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
mkdirSync(process.env.TASKBOARD_DIR, { recursive: true });
const store = await import('../server/store.ts');
const delivery = await import('../server/deliver-text.ts');
const recovery = await import('../server/text-recovery.ts');
const queue = await import('../server/message-queue.ts');
const terminalInput = await import('../server/terminal-input.ts');
const rule = '─'.repeat(80);
const screen = (agent: PromptAgent, text = '') => agent === 'codex'
  ? `\x1b[39m› ${text}\n\n  ? for shortcuts`
  : `${rule}\n\x1b[39m${agent === 'claude' ? '❯' : '>'} ${text}\n${rule}\n  ? for shortcuts`;
let n = 0;
function task(agent: PromptAgent = 'claude') {
  const id = `stuck-${++n}`;
  return store.create({ id, num: 100 + n, title: 'Stuck delivery test', agent, status: 'idle', cwd: root, folder: root, session: id, desc: '' });
}
function fixture(agent: PromptAgent = 'claude') {
  const t = task(agent);
  const state = { now: 100_000, keyAt: 0, pane: '%1:100', text: '', enters: 0, deletes: 0, accept: true,
    keyAfterTyping: false };
  const io: DeliverIO = {
    now: () => state.now, lastKeyAt: () => state.keyAt,
    wait: async ms => { state.now += ms; }, size: async () => ({ cols: 200, rows: 50, clients: 0 }),
    resize: async () => {}, saveDraft: () => null, hold: () => () => {},
    capture: async () => screen(agent, state.text),
    paste: async (_s, text) => { state.text = text; if (state.keyAfterTyping) state.keyAt = state.now; },
    tmux: async (...args) => {
      if (args[0] === 'display-message') return args.at(-1)!.includes('pane_id') ? state.pane : '';
      const key = args.at(-1);
      if (args.includes('-l')) { state.text = key!; if (state.keyAfterTyping) state.keyAt = state.now; }
      else if (key === 'Enter') { state.enters++; if (state.accept) state.text = ''; }
      else if (key === 'BSpace' || key === 'DC') { state.deletes++; state.text = ''; }
      return '';
    },
  };
  return { t, state, io };
}
const record = (f: ReturnType<typeof fixture>, text: string, extra: Partial<import('../server/text-recovery.ts').Recovery> = {}) =>
  recovery.write(f.t.id, { text, session: f.t.session, pane: f.state.pane, keyAt: 0, at: f.state.now,
    reason: 'Waits', attempts: 0, entered: false, ...extra });

test('focus reports, mouse reports and terminal answers are not typed input', () => {
  for (const data of ['\x1b[I', '\x1b[O', '\x1b[<0;12;5M\x1b[<0;12;5m', '\x1b[<64;3;4M', '\x1b[M !!', '\x1b[?1;2c',
    '\x1b[>0;276;0c', '\x1b[24;80R', '\x1b]11;rgb:1e1e/1e1e/1e1e\x07', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\', '\x1bP>|xterm.js\x1b\\', '\x1b[O\x1b[I'])
    assert.equal(terminalInput.typedInput(data), false, JSON.stringify(data));
  for (const data of ['a', 'hello', '\r', '\x7f', '\x1b[A', '\x1bOA', '\x1b[3~', '\x03', '\x1b[200~text\x1b[201~', '\x1b[Ox'])
    assert.equal(terminalInput.typedInput(data), true, JSON.stringify(data));
});

test('a held key moves the key time only when it reaches the pane, and a focus report never does', () => {
  const session = 'held-key-session';
  const written: string[] = [];
  const release = terminalInput.hold(session);
  const before = terminalInput.lastKeyAt(session);
  terminalInput.deliver(session, '\x1b[O', () => { written.push('focus'); return true; });
  terminalInput.deliver(session, 'x', () => { written.push('x'); return true; });
  assert.equal(terminalInput.lastKeyAt(session), before, 'nothing reached the pane during the hold');
  release();
  assert.deepEqual(written, ['focus', 'x'], 'the held input arrives in its order');
  assert.ok(terminalInput.lastKeyAt(session) > before, 'the typed key counts when it arrives');
  const other = 'focus-only-session';
  terminalInput.deliver(other, '\x1b[I', () => true);
  assert.equal(terminalInput.lastKeyAt(other), 0);
  terminalInput.deliver(other, 'y', () => false); // the terminal closed: the key did not arrive
  assert.equal(terminalInput.lastKeyAt(other), 0);
});

test('a key while Taskboard types: no Enter, the message is kept for a retry, and the record says Enter was not pressed', async () => {
  const f = fixture(); f.state.keyAfterTyping = true;
  await assert.rejects(delivery.deliverText(f.t, 'Approved card message', f.io), e => {
    assert.ok(e instanceof delivery.CleanupPending, String(e));
    assert.ok(e instanceof delivery.NotTyped && e.state === 'retry');
    assert.doesNotMatch((e as Error).message, /Nothing was typed|clear it in the terminal/);
    return true;
  });
  assert.equal(f.state.enters, 0);
  assert.equal(f.state.text, 'Approved card message', 'the key blocked the immediate cleanup');
  const r = recovery.read(f.t.id)!;
  assert.equal(r.entered, false);
  assert.match(r.reason, /Enter was not pressed/);
  // the watcher: first read notes the box, 3 s later the box and the keys are quiet and the box shows only our text
  f.state.keyAfterTyping = false;
  assert.equal(await delivery.recoverText(f.t, f.io), undefined);
  f.state.now += 3100;
  assert.equal(await delivery.recoverText(f.t, f.io), 'retype');
  assert.equal(f.state.text, '');
  assert.equal(f.state.enters, 0, 'the watcher never presses Enter for text that was not entered');
  assert.equal(recovery.read(f.t.id), undefined);
  // the next try types the message once
  assert.equal((await delivery.deliverText(f.t, 'Approved card message', f.io)).submitted, true);
  assert.equal(f.state.enters, 1);
});

for (const agent of ['claude', 'codex', 'antigravity'] as const) {
  test(`${agent}: the watcher removes a partial text that Taskboard typed, after a key, once the box is quiet`, async () => {
    const f = fixture(agent); f.state.text = 'Approved card';
    record(f, 'Approved card message');
    f.state.keyAt = f.state.now; // a key reached the pane after the record
    assert.equal(await delivery.recoverText(f.t, f.io), undefined);
    assert.equal(f.state.deletes, 0, 'no key while the person may still type');
    f.state.now += 3100;
    assert.equal(await delivery.recoverText(f.t, f.io), 'retype');
    assert.equal(f.state.text, ''); assert.equal(f.state.enters, 0);
  });
}

test('a person who keeps typing keeps the record waiting, and the watcher sends no keys', async () => {
  const f = fixture(); f.state.text = 'Approved card message';
  record(f, f.state.text);
  for (let i = 0; i < 5; i++) {
    f.state.keyAt = f.state.now;
    assert.equal(await delivery.recoverText(f.t, f.io), undefined);
    f.state.now += 1000;
  }
  assert.equal(f.state.deletes, 0); assert.equal(f.state.enters, 0);
  assert.match(recovery.read(f.t.id)!.reason, /a person typed/);
});

test('text that a person added is never deleted: the record ends as "mixed" and blocks nothing', async () => {
  const f = fixture(); f.state.text = 'Approved card message and my own note';
  record(f, 'Approved card message');
  f.state.keyAt = f.state.now;
  await delivery.recoverText(f.t, f.io); f.state.now += 3100;
  assert.equal(await delivery.recoverText(f.t, f.io), 'mixed');
  assert.equal(f.state.deletes, 0); assert.equal(f.state.enters, 0);
  assert.equal(f.state.text, 'Approved card message and my own note');
  assert.equal(recovery.read(f.t.id), undefined, 'a later message treats the box text as a draft');
});

test('an empty box after a key is "unknown", and without a key "emptied"', async () => {
  const f = fixture(); record(f, 'Approved card message'); f.state.keyAt = f.state.now;
  assert.equal(await delivery.recoverText(f.t, f.io), 'unknown');
  const g = fixture(); record(g, 'Approved card message');
  assert.equal(await delivery.recoverText(g.t, g.io), 'emptied');
});

test('an older record (no entered field) with the whole message ends after the keys stop', async () => {
  // the record of #23 on 2026-11-30: the box held the whole message, "Cleanup waits: a person typed or the input box changed"
  const f = fixture(); f.state.text = 'Taskboard card approved';
  recovery.write(f.t.id, { text: f.state.text, session: f.t.session, pane: f.state.pane, keyAt: 0, at: f.state.now,
    reason: 'Cleanup waits: a person typed or the input box changed.', attempts: 0, box: '❯Taskboardcardapproved' });
  f.state.keyAt = f.state.now;
  await delivery.recoverText(f.t, f.io); f.state.now += 3100;
  await delivery.recoverText(f.t, f.io);
  f.state.now += 3100;
  assert.equal(await delivery.recoverText(f.t, f.io), 'submitted');
  assert.equal(f.state.enters, 1, 'one watcher Enter on the exact text, as for any older record');
});

// The queue side: the tick runs the watcher, then types the message again in order.
function writeQueue(taskId: string, items: object[]) {
  mkdirSync(store.taskDir(taskId), { recursive: true });
  writeFileSync(join(store.taskDir(taskId), 'message-queue.json'), JSON.stringify(items));
}
const item = (id: string, text: string, extra: object = {}) => ({ id, text, kind: 'message', from: 'taskboard',
  queued: new Date(Date.now() - 6 * 3600_000).toISOString(), state: 'failed', tries: 1, reason: 'x', ...extra });
const legacyReason = 'A dashboard terminal sent a key while Taskboard typed the message. Enter was not pressed. The input box of #17 may hold a part of the text: clear it in the terminal, then send again. Cleanup waits for a safe input box. Taskboard recorded the text for its watcher.';

test('stuck messages from before the fix: each from a task is queued again once, in order, when the transcript does not show it', async () => {
  const t = task(), from = task().id;
  const transcript = join(root, `${t.id}.jsonl`);
  const start = Date.now() - 7 * 3600_000;
  writeFileSync(transcript, [
    { type: 'user', timestamp: new Date(start).toISOString(), message: { content: 'the first prompt' } },
    { type: 'user', timestamp: new Date(Date.now() - 5 * 3600_000).toISOString(), message: { content: 'Second digest' } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  store.update(t.id, { transcript });
  writeQueue(t.id, [
    item('one', 'First digest', { from, reason: legacyReason, blockedAt: new Date().toISOString() }),
    item('two', 'Second digest', { from, reason: legacyReason, blockedAt: new Date().toISOString() }),
    item('three', 'Third digest', { from, reason: 'Message three waited for 5 minutes. Automatic delivery stopped. Message cleanup waits in #17: Cleanup waits: a person typed or the input box changed.', blockedAt: new Date().toISOString() }),
    item('four', 'Other failure', { from, reason: 'The task is archived or set aside.' }),
    item('five', 'An old digest', { reason: legacyReason, blockedAt: new Date().toISOString() }),
    item('six', 'Two days old', { from, reason: legacyReason, blockedAt: new Date().toISOString(), queued: new Date(Date.now() - 48 * 3600_000).toISOString() }),
  ]);
  // the tick runs resumeStuck for a task that can take input, then types; here only the first step runs
  queue.resumeStuck(store.get(t.id)!);
  const byId = Object.fromEntries(queue.list(t.id).map(q => [q.id, q]));
  assert.equal(byId.one.state, 'queued', 'not in the transcript: typed again');
  assert.equal(byId.two.state, 'delivered', 'the transcript shows it: never typed again');
  assert.equal(byId.three.state, 'queued', 'it waited behind the cleanup and was never typed');
  assert.equal(byId.four.state, 'failed', 'other failures stay as they are');
  assert.equal(byId.five.state, 'failed', 'a newer digest replaces an old one');
  assert.equal(byId.six.state, 'failed', 'a message older than a day is not sent late');
  assert.deepEqual(queue.list(t.id).filter(q => q.state === 'queued').map(q => q.id), ['one', 'three'], 'the order stays');
  assert.deepEqual(queue.forView(t.id).filter(m => m.state === 'queued').map(m => 'late' in m && m.late), [false, false], 'the late check counts from the new queue time');
  // a second run changes nothing more: no message is queued twice
  queue.resumeStuck(store.get(t.id)!);
  assert.equal(queue.list(t.id).filter(q => q.state === 'queued').length, 2);
  assert.equal(queue.list(t.id).find(q => q.id === 'one')!.requeues, 1);
});

test('a stuck message whose Enter was never pressed is queued again, also without a readable transcript', async () => {
  const t = task();
  writeQueue(t.id, [item('lone', 'Digest', { from: task().id, reason: legacyReason, blockedAt: new Date().toISOString() })]);
  queue.resumeStuck(store.get(t.id)!);
  const q = queue.list(t.id)[0];
  assert.equal(q.state, 'queued');
  assert.equal(q.requeues, 1);
  const reason = q.reason;
  queue.resumeStuck(store.get(t.id)!);
  assert.equal(queue.list(t.id)[0].reason, reason);
});

test.after(() => { queue.stop(); rmSync(root, { recursive: true, force: true }); });
