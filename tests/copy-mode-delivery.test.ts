// Task 268: a person who scrolled back in a dashboard terminal (tmux copy mode) was sent to the newest output every
// 2 to 4 s, because each delivery try of the message queue ended copy mode before it checked the input box. These tests
// use a fake pane: a key or "send-keys -X cancel" in copy mode ends copy mode, as the tmux bindings of Taskboard do.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { DeliverIO } from '../server/deliver-text.ts';
import type { PromptAgent } from '../server/type-command.ts';

const root = mkdtempSync(join(tmpdir(), 'tb-copy-mode-delivery-'));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
mkdirSync(process.env.TASKBOARD_DIR, { recursive: true });
const store = await import('../server/store.ts');
const delivery = await import('../server/deliver-text.ts');
const recovery = await import('../server/text-recovery.ts');

const rule = '─'.repeat(80);
const screen = (agent: PromptAgent, text = '') => agent === 'codex'
  ? `\x1b[39m› ${text}\n\n  ? for shortcuts`
  : `${rule}\n\x1b[39m${agent === 'claude' ? '❯' : '>'} ${text}\n${rule}\n  ? for shortcuts`;

let n = 0;
// view.activity: #{session_activity} in seconds (the last key or mouse event of a client); unset means "now"
function fixture(agent: PromptAgent = 'antigravity', view: { copy: boolean; scroll: number; selection: boolean; attached: number; activity?: number } = { copy: true, scroll: 120, selection: false, attached: 1 },
  draw: (text: string) => string = text => screen(agent, text)) {
  const id = `copy-${++n}`;
  const t = store.create({ id, num: 200 + n, title: 'Copy mode test', agent, status: 'idle', cwd: root, folder: root, session: id, desc: '' });
  const state = { now: 100_000, text: '', box: undefined as string | undefined, enters: 0, keys: [] as string[], cancels: 0, resizes: 0, view };
  const io: DeliverIO = {
    now: () => state.now, lastKeyAt: () => 0, wait: async ms => { state.now += ms; },
    size: async () => ({ cols: 60, rows: 16, clients: state.view.attached }), resize: async () => { state.resizes++; },
    saveDraft: () => null, hold: () => () => {},
    capture: async () => draw(state.box ?? state.text),
    paste: async (_s, text) => { state.view.copy = false; state.text = text; },
    tmux: async (...args) => {
      if (args[0] === 'display-message') {
        const f = args.at(-1)!;
        if (f.includes('pane_id')) return '%1:100';
        if (f === delivery.PANE_VIEW) return `${state.view.copy ? 'copy-mode' : ''}|${state.view.copy ? state.view.scroll : ''}|${state.view.selection ? 1 : 0}|${state.view.attached}|${Math.floor((state.view.activity ?? state.now / 1000))}`;
        return '';
      }
      if (args[0] !== 'send-keys') return '';
      if (args.includes('-X')) { if (args.at(-1) === 'cancel') { state.cancels++; state.view.copy = false; } return ''; }
      // the Taskboard copy-mode bindings end copy mode and pass the key on
      state.view.copy = false;
      const key = args.at(-1)!;
      state.keys.push(key);
      if (args.includes('-l')) state.text = key;
      else if (key === 'Enter') { state.enters++; state.text = ''; }
      else if (key === 'BSpace' || key === 'DC') state.text = '';
      return '';
    },
  };
  return { t, state, io };
}

test('paneView: reading means copy mode, a client, and the view above the newest output or a recent selection', () => {
  const now = 1_000_000_000_000, at = now / 1000;
  assert.deepEqual(delivery.paneView(`copy-mode|120|0|1|${at}`, now), { copy: true, reading: true, selection: false });
  assert.deepEqual(delivery.paneView(`copy-mode|0|1|1|${at}`, now), { copy: true, reading: true, selection: true });
  assert.deepEqual(delivery.paneView(`copy-mode|0|0|1|${at}`, now), { copy: true, reading: false, selection: false });
  assert.deepEqual(delivery.paneView(`copy-mode|120|0|0|${at}`, now), { copy: true, reading: false, selection: false });
  assert.deepEqual(delivery.paneView('||0|1|\n', now), { copy: false, reading: false, selection: false });
  assert.deepEqual(delivery.paneView('', now), { copy: false, reading: false, selection: false });
  // no input time (an older format): a selection still counts as reading
  assert.deepEqual(delivery.paneView('copy-mode|0|1|1', now), { copy: true, reading: true, selection: true });
  // a scrolled-back view counts as reading however old the last input is
  assert.deepEqual(delivery.paneView(`copy-mode|45|0|1|${at - 3600}`, now), { copy: true, reading: true, selection: false });
  assert.deepEqual(delivery.paneView(`copy-mode|45|1|1|${at - 3600}`, now), { copy: true, reading: true, selection: false });
});

// Task 547: the tmux state of #198 read on 2026-12-22 (tmux 3.8) while 3 messages waited 7 minutes with the reason
// "scrolled back": copy mode, scroll_position 0, selection_present 1 (2 cells, selection_start 66,4905 to
// selection_end 67,4905), 1 client. The last client input was 44 s before the read. The screen under copy mode
// showed the empty Antigravity prompt (tests/fixtures/screens/antigravity-task198-live-prompt-2026-12-22.ansi).
const read198 = 1797928959 * 1000, input198 = 1797928915;
const view198 = `copy-mode|0|1|1|${input198}\n`;
test('paneView with the #198 values: a selection 44 s after the last input waits, the same selection after 7 minutes does not', () => {
  assert.deepEqual(delivery.paneView(view198, read198), { copy: true, reading: true, selection: true });
  assert.deepEqual(delivery.paneView(view198, input198 * 1000 + delivery.SELECTION_IDLE_MS - 1), { copy: true, reading: true, selection: true });
  assert.deepEqual(delivery.paneView(view198, input198 * 1000 + delivery.SELECTION_IDLE_MS), { copy: true, reading: false, selection: false });
  assert.deepEqual(delivery.paneView(view198, input198 * 1000 + 7 * 60_000), { copy: true, reading: false, selection: false });
});

const live198 = readFileSync(new URL('./fixtures/screens/antigravity-task198-live-prompt-2026-12-22.ansi', import.meta.url), 'utf8');
const draw198 = (text: string) => text ? live198.replace('\x1b[94m>\x1b[39m\n', `\x1b[94m>\x1b[39m ${text}\n`) : live198;

test('#198 screen: a message is typed when a selection at the newest output is older than the idle limit', async () => {
  const f = fixture('antigravity', { copy: true, scroll: 0, selection: true, attached: 1 }, draw198);
  f.state.now = read198 + 7 * 60_000; // the selection of the #198 read, 7 minutes later
  f.state.view.activity = input198;
  assert.equal((await delivery.deliverText(f.t, 'Hello agent', f.io)).submitted, true);
  assert.equal(f.state.cancels, 1);
  assert.equal(f.state.keys[0], 'Hello agent');
  assert.equal(f.state.enters, 1);
});

test('#198 screen: a message waits while the selection is recent, with a selection reason and not "scrolled back"', async () => {
  const f = fixture('antigravity', { copy: true, scroll: 0, selection: true, attached: 1 }, draw198);
  f.state.now = read198; // the #198 read: the last input was 44 s before
  f.state.view.activity = input198;
  await assert.rejects(delivery.deliverText(f.t, 'Hello agent', f.io), (e: unknown) =>
    e instanceof delivery.NotTyped && e.state === 'busy' && /selected text/.test(e.reason) && !/scrolled back/.test(e.reason));
  assert.equal(f.state.view.copy, true);
  assert.equal(f.state.cancels, 0);
  assert.deepEqual(f.state.keys, []);
  // the selection stays, nobody clicks: after the idle limit the next try types the message
  f.state.now += delivery.SELECTION_IDLE_MS;
  assert.equal((await delivery.deliverText(f.t, 'Hello agent', f.io)).submitted, true);
  assert.equal(f.state.cancels, 1);
});

test('#198 screen: a view scrolled back stays a wait however long nobody touches the terminal', async () => {
  const f = fixture('antigravity', { copy: true, scroll: 45, selection: false, attached: 1 }, draw198);
  f.state.now = read198 + 3600_000;
  f.state.view.activity = input198;
  await assert.rejects(delivery.deliverText(f.t, 'Hello agent', f.io), (e: unknown) =>
    e instanceof delivery.NotTyped && /scrolled back/.test(e.reason));
  assert.equal(f.state.cancels, 0);
});

for (const agent of ['antigravity', 'codex', 'claude'] as const) {
  test(`${agent}: a message waits while a person reads older output, with no key and no resize`, async () => {
    const f = fixture(agent);
    for (let i = 0; i < 5; i++) {
      await assert.rejects(delivery.deliverText(f.t, 'Hello agent', f.io), (e: unknown) =>
        e instanceof delivery.NotTyped && e.state === 'busy' && /scrolled back/.test(e.reason));
    }
    assert.equal(f.state.view.copy, true);
    assert.equal(f.state.view.scroll, 120);
    assert.equal(f.state.cancels, 0);
    assert.deepEqual(f.state.keys, []);
    assert.equal(f.state.resizes, 0);
    assert.equal(recovery.read(f.t.id), undefined);
  });
}

test('a message waits while a person selects text in copy mode at the newest output', async () => {
  const f = fixture('antigravity', { copy: true, scroll: 0, selection: true, attached: 1 });
  await assert.rejects(delivery.deliverText(f.t, 'Hello agent', f.io), delivery.NotTyped);
  assert.equal(f.state.view.copy, true);
  assert.equal(f.state.cancels, 0);
});

test('the message is typed after the person goes back to the newest output', async () => {
  const f = fixture('antigravity');
  await assert.rejects(delivery.deliverText(f.t, 'Hello agent', f.io), delivery.NotTyped);
  f.state.view.copy = false;
  assert.equal((await delivery.deliverText(f.t, 'Hello agent', f.io)).submitted, true);
  assert.equal(f.state.enters, 1);
});

test('copy mode at the newest output with no selection ends right before the first key', async () => {
  const f = fixture('antigravity', { copy: true, scroll: 0, selection: false, attached: 1 });
  assert.equal((await delivery.deliverText(f.t, 'Hello agent', f.io)).submitted, true);
  assert.equal(f.state.cancels, 1);
  assert.equal(f.state.keys[0], 'Hello agent');
});

test('copy mode with no client attached ends as before: nobody reads it', async () => {
  const f = fixture('antigravity', { copy: true, scroll: 120, selection: false, attached: 0 });
  assert.equal((await delivery.deliverText(f.t, 'Hello agent', f.io)).submitted, true);
  assert.equal(f.state.cancels, 1);
});

test('a try that types nothing (a paste placeholder in the box) leaves copy mode at the newest output alone', async () => {
  // the #198 case: the box held "[Pasted text #1 1937 chars]", and each try ended copy mode before it gave up
  const f = fixture('antigravity', { copy: true, scroll: 0, selection: false, attached: 1 });
  f.state.box = '[Pasted text #1 1937 chars]';
  f.state.now += 10_000; // the draft is quiet, so deliverText tries to move it
  delivery.noteBox(f.t.session, screen('antigravity', f.state.box), 'antigravity', 0);
  await assert.rejects(delivery.deliverText(f.t, 'Hello agent', f.io), delivery.NotTyped);
  assert.equal(f.state.view.copy, true);
  assert.equal(f.state.cancels, 0);
  assert.deepEqual(f.state.keys, []);
});

test('the cleanup watcher sends no key while a person reads older output', async () => {
  const f = fixture('antigravity');
  f.state.text = 'Hello agent';
  recovery.write(f.t.id, { text: 'Hello agent', session: f.t.session, pane: '%1:100', keyAt: 0, at: f.state.now,
    reason: 'Waits', attempts: 0, entered: false });
  f.state.now += 10_000;
  assert.equal(await delivery.recoverText(f.t, f.io), undefined);
  assert.equal(f.state.view.copy, true);
  assert.deepEqual(f.state.keys, []);
  assert.match(recovery.read(f.t.id)!.reason, /Cleanup waits: .*scrolled back/);
  // back at the newest output, the watcher removes Taskboard's own text
  f.state.view.copy = false;
  delivery.noteBox(f.t.session, screen('antigravity', 'Hello agent'), 'antigravity', 0);
  assert.equal(await delivery.recoverText(f.t, f.io), 'retype');
  assert.equal(f.state.text, '');
});
