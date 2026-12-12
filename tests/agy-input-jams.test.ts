import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
// Task 178: messages to Antigravity tasks waited until they failed, and the user had to clear the input box by hand.
// Causes found on 2026-12-09 (Antigravity CLI 1.5.27):
// 1. While a background command runs, agy draws a panel between rules below the box. Taskboard read that panel as the
//    box, so an empty box counted as a draft that cannot be typed back (tasks 54, 68, 70, 139).
// 2. agy shows a long paste as "[Pasted text #1 1007 chars]". Taskboard did not know that form, took its own pasted
//    message for other text, and left the placeholder in the box, where it blocked every later message.
// 3. A pasted block, a long line or shell mode could not be moved out of the box from the screen. Antigravity tasks
//    now run with Taskboard's $EDITOR, and ctrl+g moves the whole draft through a file.
// The tmux cases use the fake agent (tests/fixtures/fake-agent.cjs) in its Antigravity mode.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { waitFor } from './helpers/wait-for.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-agy-jams-')));
process.env.HOME = join(root, 'home');
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-agy-jams-${process.pid}`);
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.TASKBOARD_DIR, { recursive: true });
writeFileSync(join(process.env.TASKBOARD_DIR, 'machine.json'), JSON.stringify({ controller: { autostart: false }, permissions: { trustWorkspaces: false } }));
const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, 'agy'), readFileSync(join(import.meta.dirname, 'fixtures', 'fake-agent.cjs'), 'utf8'), { mode: 0o755 });
// the editor that Taskboard gives Antigravity tasks (instance.ts writes the same wrapper into TB_DIR/bin)
const editorScript = join(import.meta.dirname, '..', 'server', 'hooks', 'agy-editor.mjs');
writeFileSync(join(bin, 'tb-agy-editor'), `#!/bin/sh\nexec node ${JSON.stringify(editorScript)} "$@"\n`, { mode: 0o755 });

const store = await import('../server/store.ts');
const tmux = await import('../server/tmux.ts');
const { boxState, inputBox, plainText, attachedMedia } = await import('../server/type-command.ts');
const { deliverText, holdsText, draftText, agyPasteLength, NotTyped } = await import('../server/deliver-text.ts');
const agyEditor = await import('../server/agy-editor.ts');

const rule = '─'.repeat(100);
const agyScreen = (box: string[], opts: { panel?: string[]; above?: string[] } = {}) => [
  'Antigravity CLI', ...(opts.above || []), rule, ...box, rule, ...(opts.panel ? [...opts.panel, rule] : []),
  '? for shortcuts                                       auto · Gemini 4 Neon · xhigh · 1 task(s) · /tasks'].join('\n');
// observed in task 70 on 2026-12-09 (the box is empty; a background command runs)
const PANEL = ['  ● [02:12:25] tb inbox wait --timeout 3000 running'];

test('an empty box above a panel of background commands is empty, not a draft (cause 1)', () => {
  const screen = agyScreen(['>'], { panel: PANEL });
  assert.equal(inputBox(screen, 'antigravity'), '>');
  assert.equal(boxState(screen, 'antigravity'), 'empty');
  // a draft above the panel is read as the draft
  // a person's draft has the default color; a screen without colors would read it as the agent's hint
  const draft = agyScreen(['\x1b[94m>\x1b[39m half a sentence'], { panel: PANEL });
  assert.equal(boxState(draft, 'antigravity'), 'draft');
  assert.equal(draftText(draft, 'antigravity', 120), 'half a sentence');
  // a question in the panel or below the box still blocks keys
  assert.equal(boxState(agyScreen(['>'], { panel: ['  Do you want to proceed?', '  > 1. Yes'] }), 'antigravity'), 'question');
  // the last pair of rules stays the box when it has the prompt mark (no panel)
  assert.equal(boxState(agyScreen(['>']), 'antigravity'), 'empty');
  // Claude Code is read as before
  assert.equal(boxState([rule, '❯ ', rule, '  ? for shortcuts'].join('\n'), 'claude'), 'empty');
});

test('the agy paste placeholder with its length counts as the pasted text (cause 2)', () => {
  const text = 'x'.repeat(1007);
  const screen = agyScreen(['> [Pasted text #1 1007 chars]']);
  assert.equal(agyPasteLength(screen, 'antigravity'), 1007);
  assert.equal(holdsText(screen, text, 'antigravity', true), true);
  assert.equal(holdsText(screen, 'x'.repeat(1006), 'antigravity', true), false);
  assert.equal(holdsText(agyScreen(['> abc [Pasted text #1 1007 chars]']), text, 'antigravity', true), false);
  // the older form without a length still counts for Claude Code and Antigravity
  assert.equal(holdsText(agyScreen(['> [Pasted text #2]']), text, 'antigravity', true), true);
  assert.equal(agyPasteLength(screen, 'claude'), null);
});

test('a box that scrolls ("↑ 5 more lines") is not read as the draft', () => {
  assert.equal(draftText(agyScreen(['> ↑ 5 more lines', '  w136 w137', '  w159 w160']), 'antigravity', 2000), null);
});

test('an attached image or file above the box makes the box a draft', () => {
  const screen = agyScreen(['>'], { above: ['  ▸ 📎 2 media attached  (ctrl+o to expand)'] });
  assert.equal(attachedMedia(screen, 'antigravity'), true);
  assert.equal(boxState(screen, 'antigravity'), 'draft');
  // the same row in earlier output, with the agent's reply below it, is history
  assert.equal(boxState(agyScreen(['>'], { above: ['  ▸ 📎 2 media attached  (ctrl+o to expand)', '  ok'] }), 'antigravity'), 'empty');
});

test('editorEnv: Taskboard\'s editor, unless the account settings name another editor', () => {
  const dir = join(root, 'settings'); mkdirSync(dir, { recursive: true });
  const f = join(dir, 'settings.json');
  assert.equal(agyEditor.editorEnv(join(dir, 'missing.json'), 'nano')?.TB_REAL_EDITOR, 'nano');
  writeFileSync(f, JSON.stringify({ editor: 'auto' }));
  assert.match(agyEditor.editorEnv(f, '')!.EDITOR, /tb-agy-editor$/);
  writeFileSync(f, JSON.stringify({ editor: 'vim' }));
  assert.equal(agyEditor.editorEnv(f, ''), null);
  // Taskboard's own editor is never the real editor
  writeFileSync(f, '{}');
  assert.equal(agyEditor.editorEnv(f, '/x/bin/tb-agy-editor')!.TB_REAL_EDITOR, '');
});

let num = 300;
const submitted = (t: { id: string }) => {
  const f = join(store.taskDir(t.id), 'submitted.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { text: string; media?: number }) : [];
};
const boxJson = (t: { id: string }) => JSON.parse(readFileSync(join(store.taskDir(t.id), 'box.json'), 'utf8')) as { text: string; shown: string };
const setState = (t: { id: string }, state: object) => writeFileSync(join(store.taskDir(t.id), 'fake-state.json'), JSON.stringify(state));
async function agyTask(opts: { editor?: boolean } = {}) {
  const n = ++num;
  const t = store.create({ id: `agy-${n}`, num: n, title: 'Antigravity fixture', agent: 'antigravity', status: 'idle', cwd: root, folder: root, session: `task-${n}`, desc: '', agyEditor: opts.editor || undefined });
  mkdirSync(store.taskDir(t.id), { recursive: true });
  const env: Record<string, string> = { TASK_DIR: store.taskDir(t.id), FAKE_AGENT: 'antigravity', FAKE_AGY_PASTE: '1000', PATH: `${bin}:${process.env.PATH}` };
  if (opts.editor) Object.assign(env, { EDITOR: join(bin, 'tb-agy-editor'), TB_REAL_EDITOR: 'false' });
  await tmux.newSession(t.session, root, env, ['node', join(bin, 'agy')]);
  await waitFor(async () => /for shortcuts/.test(await tmux.capture(t.session, 0)), {
    description: 'the fake agy to draw its input box', state: async () => await tmux.capture(t.session, 0),
  });
  return t;
}
const showBox = async (t: { session: string }, want: (box: string) => boolean, what: string) => waitFor(async () => want(inputBox(plainText(await tmux.capture(t.session, 0)), 'antigravity') || ''), {
  description: what, state: async () => await tmux.capture(t.session, 0),
});
// a draft is moved only after it stayed the same for 3 s: the first call notes it, a call 3 s later types
async function deliverAroundDraft(t: Parameters<typeof deliverText>[0], text: string) {
  await assert.rejects(deliverText(t, text), (e: unknown) => e instanceof NotTyped && e.state === 'draft');
  await new Promise(r => setTimeout(r, 3200));
  return deliverText(t, text);
}

test('a message reaches agy while a background command panel shows (cause 1)', { timeout: 60000 }, async () => {
  const t = await agyTask();
  try {
    setState(t, { panel: '[02:12:25] tb inbox wait --timeout 3000 running' });
    await waitFor(async () => (await tmux.capture(t.session, 0)).includes('tb inbox wait'), { description: 'the panel', state: async () => await tmux.capture(t.session, 0) });
    const r = await deliverText(t, 'Review the new commit.');
    assert.equal(r.submitted, true);
    assert.deepEqual(submitted(t).map(s => s.text), ['Review the new commit.']);
  } finally { await tmux.killSession(t.session); }
});

test('a long message that agy shows as "[Pasted text #1 N chars]" is submitted (cause 2)', { timeout: 60000 }, async () => {
  const t = await agyTask();
  try {
    const text = 'Please review the merge. '.repeat(60).trim();
    const r = await deliverText(t, text);
    assert.equal(r.submitted, true);
    assert.deepEqual(submitted(t).map(s => s.text), [text]);
  } finally { await tmux.killSession(t.session); }
});

test('a placeholder that an earlier Taskboard try left in the box is removed, and the message is delivered', { timeout: 60000 }, async () => {
  const t = await agyTask();
  try {
    const old = 'An earlier message that was pasted and not submitted. '.repeat(25).trim();
    writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify([{ id: 'old1', text: old, state: 'failed', typingStartedAt: new Date().toISOString() }]));
    await tmux.paste(t.session, old, false);
    await showBox(t, b => /\[Pasted text #1 \d+ chars\]/.test(b), 'the leftover placeholder');
    const r = await deliverAroundDraft(t, 'The new message.');
    assert.equal(r.submitted, true);
    assert.deepEqual(submitted(t).map(s => s.text), ['The new message.']);
    assert.match(store.readLog(t.id), /Removed "\[Pasted text \d+ chars\]"/);
  } finally { await tmux.killSession(t.session); }
});

test('a pasted block of a person stays when Taskboard does not know its length, without the editor', { timeout: 60000 }, async () => {
  const t = await agyTask();
  try {
    await tmux.paste(t.session, 'y'.repeat(2500), false);
    await showBox(t, b => b.includes('[Pasted text #1 2500 chars]'), 'the pasted block');
    await assert.rejects(deliverAroundDraft(t, 'A message.'), /cannot type back exactly/);
    assert.deepEqual(submitted(t), []);
    assert.equal(boxJson(t).text, 'y'.repeat(2500));
  } finally { await tmux.killSession(t.session); }
});

test('with Taskboard\'s editor, a pasted block and several lines move out and come back byte for byte (cause 3)', { timeout: 60000 }, async () => {
  const t = await agyTask({ editor: true });
  try {
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', 'abc ');
    await tmux.paste(t.session, 'z'.repeat(2500), false);
    await tmux.paste(t.session, 'line one\n  line two\nlast line', false);
    await showBox(t, b => b.includes('[Pasted text #1 2500 chars]') && b.includes('last line'), 'the mixed draft');
    const before = boxJson(t).text;
    const r = await deliverAroundDraft({ ...t, agyEditor: true }, 'The message.');
    assert.equal(r.submitted, true);
    assert.equal(r.draft, 'kept');
    assert.deepEqual(submitted(t).map(s => s.text), ['The message.']);
    assert.equal(boxJson(t).text, before);
  } finally { await tmux.killSession(t.session); }
});

test('with Taskboard\'s editor, a shell command draft comes back in shell mode', { timeout: 60000 }, async () => {
  const t = await agyTask({ editor: true });
  try {
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', '!');
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', 'ls -la');
    await showBox(t, b => b === '! ls -la', 'the shell draft');
    const r = await deliverAroundDraft({ ...t, agyEditor: true }, 'The message.');
    assert.equal(r.submitted, true);
    assert.deepEqual(submitted(t).map(s => s.text), ['The message.']);
    await showBox(t, b => b === '! ls -la', 'the shell draft back');
  } finally { await tmux.killSession(t.session); }
});

test('a message waits while an image is attached, so the image does not go with it', { timeout: 60000 }, async () => {
  const t = await agyTask({ editor: true });
  try {
    setState(t, { media: 1 });
    await waitFor(async () => (await tmux.capture(t.session, 0)).includes('media attached'), { description: 'the media row', state: async () => await tmux.capture(t.session, 0) });
    await assert.rejects(deliverAroundDraft({ ...t, agyEditor: true }, 'A message.'), /image or file attached/);
    assert.deepEqual(submitted(t), []);
  } finally { await tmux.killSession(t.session); }
});
