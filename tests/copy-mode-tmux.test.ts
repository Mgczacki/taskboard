// Task 268 with a real tmux server on a private socket and the Taskboard copy-mode bindings. It checks the two possible
// causes of the jump to the newest output in an Antigravity terminal:
// 1. new output from a program on the normal screen (Antigravity does not use the alternate screen) moves the view;
// 2. a key from Taskboard ends copy mode.
// Then it runs deliverText against that pane while a client is attached and the view is scrolled back.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TestResources } from './helpers/test-resources.ts';
import type { DeliverIO } from '../server/deliver-text.ts';

const resources = new TestResources();
const socket = resources.socket(`tb-copy-mode-${process.pid}`);
const root = mkdtempSync(join(tmpdir(), 'tb-copy-mode-tmux-'));
process.env.TASKBOARD_TMUX_SOCKET = socket;
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
mkdirSync(process.env.TASKBOARD_DIR, { recursive: true });
const store = await import('../server/store.ts');
const delivery = await import('../server/deliver-text.ts');
const { COPY_BINDINGS } = await import('../scripts/tmux-settings.mjs');
const { spawnPty } = await import('../server/pty-spawn.ts');
const tmuxServer = await import('../server/tmux.ts');

const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const view = (s: string) => tmux('display-message', '-p', '-t', `=${s}:`, '#{pane_mode}|#{scroll_position}|#{alternate_on}').trim();

// a program on the normal screen that prints 400 lines and then one line every 200 ms, as an agent that works
function session(name: string) {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', name, '-x', '100', '-y', '30',
    `sh -c 'i=0; while [ $i -lt 400 ]; do i=$((i+1)); echo line $i; done; while true; do echo tick; sleep 0.2; done'`);
  tmux('set-option', '-g', 'mouse', 'on');
  const file = join(root, 'copy.conf');
  writeFileSync(file, COPY_BINDINGS);
  tmux('source-file', file);
}
async function scrollBack(name: string) {
  tmux('copy-mode', '-t', `=${name}:`);
  tmux('send-keys', '-X', '-t', `=${name}:`, '-N', '60', 'scroll-up');
  await sleep(100);
}

test.after(() => { try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }); } catch { /* gone */ } });

test('output on the normal screen keeps the copy-mode view, and a typed key ends copy mode', async () => {
  session('cause');
  await sleep(500);
  await scrollBack('cause');
  const [mode, scroll, alt] = view('cause').split('|');
  assert.equal(mode, 'copy-mode');
  assert.equal(alt, '0');
  await sleep(1500); // about 7 new lines arrive
  assert.equal(view('cause'), `copy-mode|${scroll}|0`, 'new output does not move the view');
  tmux('send-keys', '-t', '=cause:', '-l', 'x');
  assert.equal(view('cause').split('|')[0], '', 'a typed key ends copy mode');
  await scrollBack('cause');
  tmux('send-keys', '-X', '-t', '=cause:', 'cancel');
  assert.equal(view('cause').split('|')[0], '', 'the cancel command ends copy mode');
});

test('deliverText sends no key to an attached pane that a person scrolled back', async () => {
  session('deliver');
  const client = spawnPty('tmux', ['-L', socket, 'attach-session', '-t', '=deliver'], { name: 'xterm-256color', cols: 100, rows: 30, env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string> });
  try {
    await sleep(500);
    await scrollBack('deliver');
    const before = view('deliver');
    assert.match(before, /^copy-mode\|[1-9]/);
    const t = store.create({ id: 'deliver', num: 1, title: 'tmux test', agent: 'antigravity', status: 'idle', cwd: root, folder: root, session: 'deliver', desc: '' });
    const keys: string[][] = [];
    const io: DeliverIO = {
      tmux: async (...args) => { if (args[0] === 'send-keys' || args[0] === 'resize-window') keys.push(args); return tmux(...args); },
      capture: async () => tmux('capture-pane', '-p', '-e', '-t', '=deliver:'),
      paste: async () => { keys.push(['paste']); }, wait: sleep,
      size: async () => ({ cols: 100, rows: 30, clients: 1 }), resize: async () => { keys.push(['resize']); },
      lastKeyAt: () => 0, hold: () => () => {}, saveDraft: () => null, now: Date.now,
    };
    for (let i = 0; i < 3; i++) await assert.rejects(delivery.deliverText(t, 'Hello agent', io), (e: unknown) => e instanceof delivery.NotTyped && /scrolled back/.test(e.reason));
    assert.deepEqual(keys, []);
    await sleep(500);
    assert.equal(view('deliver'), before, 'the view stays where the person scrolled');
  } finally { client.kill(); }
});

// Task 577: the real #198 screen (Antigravity, the live prompt at the bottom) at 200 x 50, with older output above it.
// A person selects text near the top: the copy-mode cursor is where the drag ended. Then another terminal makes the
// window 30 rows high. Without the fix tmux moves the view 20 lines up and clears the selection: nobody scrolled, but
// the delivery check read "scrolled back" and the messages waited with no time limit.
const screen198 = new URL('./fixtures/screens/antigravity-task198-live-prompt-2026-12-22.ansi', import.meta.url).pathname;
async function selectNearTop(name: string) {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', name, '-x', '200', '-y', '50',
    `sh -c 'i=0; while [ $i -lt 200 ]; do i=$((i+1)); echo older $i; done; cat ${screen198}; sleep 1000'`);
  const client = spawnPty('tmux', ['-L', socket, 'attach-session', '-t', '=' + name], { name: 'xterm-256color', cols: 200, rows: 50, env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string> });
  await sleep(500);
  tmux('set-option', '-w', '-t', `=${name}:`, 'window-size', 'manual');
  assert.match(tmux('capture-pane', '-p', '-t', `=${name}:`), /^>\s*$/m, 'the #198 prompt shows');
  tmux('copy-mode', '-t', `=${name}:`);
  for (const step of ['top-line', 'begin-selection', 'cursor-right', 'cursor-right']) tmux('send-keys', '-X', '-t', `=${name}:`, step);
  const pane = (f: string) => tmux('display-message', '-p', '-t', `=${name}:`, f).trim();
  assert.equal(pane('#{pane_mode}|#{scroll_position}|#{selection_present}'), 'copy-mode|0|1');
  return { client, pane };
}

test('#198 screen: a plain resize to fewer rows moves a selection at the newest output to "scrolled back"', async () => {
  const { client, pane } = await selectNearTop('shrink-plain');
  try {
    tmux('resize-window', '-t', '=shrink-plain:', '-x', '200', '-y', '30');
    assert.equal(pane('#{pane_mode}|#{scroll_position}|#{selection_present}'), 'copy-mode|20|0', 'the tmux behavior that task 577 found');
    assert.equal(delivery.paneView(pane(delivery.PANE_VIEW)).reading, true);
  } finally { client.kill(); }
});

test('#198 screen: resizeWindow keeps the view at the newest output, so the message is not held as "scrolled back"', async () => {
  const { client, pane } = await selectNearTop('shrink-fixed');
  try {
    await tmuxServer.resizeWindow('shrink-fixed', 200, 30);
    assert.equal(pane('#{window_height}|#{pane_mode}|#{scroll_position}|#{selection_present}'), '30|copy-mode|0|0');
    assert.equal(delivery.paneView(pane(delivery.PANE_VIEW)).reading, false);
    const t = store.create({ id: 'shrink-fixed', num: 2, title: 'tmux test', agent: 'antigravity', status: 'idle', cwd: root, folder: root, session: 'shrink-fixed', desc: '' });
    const keys: string[][] = [];
    const io: DeliverIO = {
      tmux: async (...args) => { if (args[0] === 'send-keys') keys.push(args); return tmux(...args); },
      capture: async () => tmux('capture-pane', '-p', '-e', '-t', '=shrink-fixed:'),
      paste: async () => { keys.push(['paste']); }, wait: ms => sleep(Math.min(ms, 50)),
      size: async () => ({ cols: 200, rows: 30, clients: 1 }), resize: async () => {},
      lastKeyAt: () => 0, hold: () => () => {}, saveDraft: () => null, now: Date.now,
    };
    // the program is not Antigravity, so the text does not show in the box and delivery fails after it typed; the
    // check here is that Taskboard ended copy mode and typed, and did not wait for a person who reads
    await delivery.deliverText(t, 'Hello agent', io).catch((e: unknown) => assert.doesNotMatch(String((e as { reason?: string }).reason ?? e), /scrolled back|selected text/));
    assert.deepEqual(keys[0], ['send-keys', '-X', '-t', '=shrink-fixed:', 'cancel']);
    assert.ok(keys.some(k => k.includes('Hello agent')), 'the message was typed');
  } finally { client.kill(); }
});

test('resizeWindow leaves a view that a person scrolled up where it is', async () => {
  const { client, pane } = await selectNearTop('shrink-read');
  try {
    tmux('send-keys', '-X', '-t', '=shrink-read:', '-N', '40', 'scroll-up');
    const before = pane('#{scroll_position}');
    assert.ok(Number(before) > 0);
    await tmuxServer.resizeWindow('shrink-read', 200, 30);
    assert.ok(Number(pane('#{scroll_position}')) > 0, 'still above the newest output');
    assert.equal(delivery.paneView(pane(delivery.PANE_VIEW)).reading, true);
  } finally { client.kill(); }
});
