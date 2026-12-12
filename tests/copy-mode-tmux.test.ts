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
