// Task 536: an agent can show its old screen without the input box for a time after Taskboard resizes a small pane.
// Observed on 2026-12-21 in Antigravity 1.6.1 (task 198, 68x27 to 200x50): about 1.5 s without the box, then the box
// came back. Taskboard read the screen too early, typed nothing, and a task whose turn had ended got no message for
// 3 hours. These tests check that delivery waits for the box to come back after the resize.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'tb-resize-redraw-'));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
// Load server code only with await import(), after the lines above. A static import runs first, and store.create() then
// writes the test tasks to the real vault.
const store = await import('../server/store.ts');
const { VAULT } = await import('../server/config.ts');
assert.equal(VAULT, process.env.TASKBOARD_VAULT);
const { boxState, inputBox } = await import('../server/type-command.ts');
const { deliverText, NotTyped, REDRAW_MS } = await import('../server/deliver-text.ts');
import type { DeliverIO } from '../server/deliver-text.ts';
import type { PromptAgent } from '../server/type-command.ts';

// Real screens of task 198 (Antigravity 1.6.1), read with tmux capture-pane -e on 2026-12-21 (task 539):
// - idle: the turn has ended, the pane is 68x27, and the empty box shows between two rules.
// - afterResize: the same pane right after Taskboard resized it to 200x50 for a delivery. The reply and the footer
//   show, the box does not. The release of master at 15:31 UTC read this screen, typed nothing and gave up.
const screens = new URL('./fixtures/screens/', import.meta.url);
const idle = readFileSync(new URL('antigravity-1.6.1-task198-idle-68x27.ansi', screens), 'utf8');
const afterResize = readFileSync(new URL('antigravity-1.6.1-task198-after-resize-200x50.ansi', screens), 'utf8');
// The idle screen of task 198 with this text in its box, as Antigravity shows typed text (default color).
const idleWith = (text: string) => idle.replace(/\n(\x1b\[94m>\x1b\[39m)\n/, (_m, mark) => `\n${mark}${text ? ' ' + text : ''}\n`);

test('task 198 screens: the idle screen shows an empty box, the screen after the resize shows none', () => {
  assert.equal(boxState(idle, 'antigravity'), 'empty');
  assert.equal(inputBox(idle, 'antigravity'), '>');
  assert.equal(boxState(afterResize, 'antigravity'), 'no-box');
  assert.equal(boxState(idleWith('hello'), 'antigravity'), 'draft');
});

const mark = (agent: PromptAgent) => agent === 'codex' ? '›' : agent === 'claude' ? '❯' : '>';
function boxScreen(agent: PromptAgent, cols: number, text: string) {
  const rule = '─'.repeat(cols);
  const box = `\x1b[39m${mark(agent)} ${text}`;
  return ['  Next action: wait for the review.', '', ...(agent === 'codex' ? [box, ''] : [rule, box, rule]),
    '? for shortcuts                            auto · Gemini Neon · high'].join('\n');
}
// The screen that task 198 showed in the first 1.5 s after the resize: reply rows, the footer row, then blank rows.
const stale = ['  was already bouncing. On v11.5 Harbor Cannon', '? for shortcuts', ...Array(26).fill('')].join('\n');

let num = 0;
// redrawAfter: how long the agent shows `stale` after a resize. boxAt: the sizes at which the box comes back at all.
function fixture(agent: PromptAgent, redrawAfter: number, opts: { boxAt?: (cols: number) => boolean; real?: boolean } = {}) {
  const t = store.create({ id: `redraw-${++num}`, num, title: 'Resize fixture', agent, status: 'review',
    session: `redraw-${num}`, cwd: root, folder: root, desc: '' });
  const state = { now: 10_000, cols: 68, rows: 27, resizedAt: 0, resizes: [] as string[], shown: '', text: '',
    submitted: [] as string[] };
  const io: DeliverIO = {
    now: () => state.now, lastKeyAt: () => 0, wait: async ms => { state.now += ms; },
    size: async () => ({ cols: state.cols, rows: state.rows, clients: 1 }),
    resize: async (_s, cols, rows) => { state.cols = cols; state.rows = rows; state.resizedAt = state.now; state.resizes.push(`${cols}x${rows}`); },
    hold: () => () => {}, saveDraft: () => null,
    capture: async () => {
      const old = state.resizedAt && (state.now - state.resizedAt < redrawAfter || !(opts.boxAt ?? (() => true))(state.cols));
      if (opts.real) return old ? afterResize : idleWith(state.shown);
      return old ? stale : boxScreen(agent, state.cols, state.shown);
    },
    paste: async (_s, value) => { state.text = value; state.shown = '[Pasted text #1]'; },
    tmux: async (...args) => {
      if (args[0] !== 'send-keys') return '';
      const key = args.at(-1);
      if (args.includes('-l')) state.text = state.shown = key!;
      else if (key === 'Enter') { state.submitted.push(state.text); state.text = state.shown = ''; }
      else if (key === 'DC' || key === 'BSpace') state.text = state.shown = '';
      return '';
    },
  };
  return { t, io, state };
}

for (const agent of ['antigravity', 'claude', 'codex'] as const) {
  test(`${agent}: a box that comes back 1.5 s after the resize gets the message`, async () => {
    const f = fixture(agent, 1500);
    const r = await deliverText(f.t, 'Message for the idle task', f.io);
    assert.equal(r.submitted, true);
    assert.deepEqual(f.state.submitted, ['Message for the idle task']);
    // the watched pane gets its own size back
    assert.deepEqual(f.state.resizes, ['200x50', '68x27']);
  });
}

test('task 198 real screens: the box comes back 1.5 s after the resize, and the message is typed', async () => {
  const f = fixture('antigravity', 1500, { real: true });
  const r = await deliverText(f.t, 'Message for the idle task', f.io);
  assert.equal(r.submitted, true);
  assert.deepEqual(f.state.submitted, ['Message for the idle task']);
  assert.deepEqual(f.state.resizes, ['200x50', '68x27']);
});

test('task 198 real screens: before the fix, a single read after the resize finds no box', () => {
  // what the release of master at 15:31 UTC did: settled() saw two equal reads of this screen and returned
  assert.equal(boxState(afterResize, 'antigravity'), 'no-box');
});

test('task 539: a box that does not come back at 200x50 is typed into at the old size', async () => {
  const f = fixture('antigravity', 1500, { real: true, boxAt: cols => cols === 68 });
  const r = await deliverText(f.t, 'Message for the idle task', f.io);
  assert.equal(r.submitted, true);
  assert.deepEqual(f.state.submitted, ['Message for the idle task']);
  // the old size comes back once, and no second restore follows
  assert.deepEqual(f.state.resizes, ['200x50', '68x27']);
});

test('antigravity: a box that comes back at no size stops the try without keys, and the pane gets its size back', async () => {
  const f = fixture('antigravity', Number.POSITIVE_INFINITY);
  const start = f.state.now;
  await assert.rejects(deliverText(f.t, 'Message for the idle task', f.io),
    (e: unknown) => e instanceof NotTyped && e.state === 'no-box');
  assert.deepEqual(f.state.submitted, []);
  assert.equal(f.state.text, '');
  assert.ok(f.state.now - start >= 2 * REDRAW_MS, 'the try waited for the redraw at both sizes');
  assert.ok(f.state.now - start < 2 * REDRAW_MS + 8000, 'the wait has a limit');
  assert.deepEqual(f.state.resizes, ['200x50', '68x27']);
});

test('a pane that showed no box before the resize does not wait for a redraw', async () => {
  const f = fixture('antigravity', Number.POSITIVE_INFINITY);
  f.io.capture = async () => stale;
  const start = f.state.now;
  await assert.rejects(deliverText(f.t, 'Message for the idle task', f.io),
    (e: unknown) => e instanceof NotTyped && e.state === 'no-box');
  assert.ok(f.state.now - start < REDRAW_MS);
});
