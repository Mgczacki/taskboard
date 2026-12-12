import { TestResources } from './helpers/test-resources.ts';
// Task 287: a message between tasks is never lost, and a draft never blocks the queue. Each failure kind of the brief
// runs here through the message queue, with a real tmux server and the fake agent in tests/fixtures/fake-agent.cjs:
// 1 text that Taskboard cannot type back, 2 a message typed without Enter, 3 a question, 4 Antigravity's panel,
// 5 an unknown submission, 6 archived and set aside tasks. Also the pauses between tries and the one notice.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-never-stuck-')));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
const resources = new TestResources();
process.env.TASKBOARD_CLEAN_MS = '500';
process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-never-stuck-${process.pid}`);
process.env.CODEX_HOME = join(root, 'codex');
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
mkdirSync(process.env.CODEX_HOME, { recursive: true });
const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true });
const fake = readFileSync(join(import.meta.dirname, 'fixtures', 'fake-agent.cjs'), 'utf8');
for (const name of ['claude', 'codex', 'agy']) writeFileSync(join(bin, name), fake, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
mkdirSync(process.env.TASKBOARD_DIR, { recursive: true });
writeFileSync(join(process.env.TASKBOARD_DIR, 'accounts.json'), JSON.stringify([{ id: 'codex-fixture', agent: 'codex', name: 'Codex fixture', dir: process.env.CODEX_HOME, maxParallel: 100, created: new Date().toISOString() }]));
writeFileSync(join(process.env.TASKBOARD_DIR, 'machine.json'), JSON.stringify({ controller: { autostart: false }, permissions: { trustWorkspaces: false } }));
const store = await import('../server/store.ts');
const tmux = await import('../server/tmux.ts');
const docs = await import('../server/docs.ts');
const events = await import('../server/events.ts');
const queue = await import('../server/message-queue.ts');
const recovery = await import('../server/text-recovery.ts');
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type T = ReturnType<typeof store.create>;
type Agent = 'claude' | 'codex' | 'antigravity';

store.create({ id: 'controller', num: 0, title: 'Controller', agent: 'claude', status: 'parked', cwd: root, folder: root, session: 'tb-controller', desc: '', role: 'controller' });
let num = 500;
const sender = store.create({ id: 'sender', num: 499, title: 'Sender', agent: 'claude', status: 'parked', cwd: root, folder: root, session: 'task-499', desc: '' });
const read = (t: T, name: string) => { try { return readFileSync(join(store.taskDir(t.id), name), 'utf8'); } catch { return ''; } };
const submitted = (t: T) => read(t, 'submitted.jsonl').split('\n').filter(Boolean).map(l => (JSON.parse(l) as { text: string }).text);
const box = (t: T) => JSON.parse(read(t, 'box.json')) as { text: string; shown: string };
const setState = async (t: T, state: object) => { writeFileSync(join(store.taskDir(t.id), 'fake-state.json'), JSON.stringify(state)); await wait(300); };
const item = (t: T, id?: string) => queue.list(t.id).find(q => !id || q.id === id)!;
const age = (t: T, change: object) => writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify(queue.list(t.id).map(q => ({ ...q, ...change }))));
const notices = (t: T) => readdirSync(docs.inboxDir('controller')).filter(n => n.startsWith(`delivery-${t.id}-`));
async function until(check: () => unknown, what: string, t?: T, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await wait(100); }
  assert.fail(`${what}${t ? `\n${JSON.stringify(queue.list(t.id), null, 1)}\n${await tmux.capture(t.session, 0)}` : ''}`);
}
// the server loop, which runs every 2 s
const loopUntil = (check: () => unknown, what: string, t: T, ms = 25000) => until(async () => { await queue.tick(); return check(); }, what, t, ms);
async function live(agent: Agent, status: T['status'] = 'idle', env: Record<string, string> = {}): Promise<T> {
  const n = ++num;
  const t = store.create({ id: `kind-${n}`, num: n, title: 'Fixture', agent, status, cwd: root, folder: root, session: `task-${n}`, sessionId: `fixture-${n}`, desc: '', account: agent === 'codex' ? 'codex-fixture' : undefined });
  await start(t, env);
  return store.get(t.id)!;
}
async function start(t: T, env: Record<string, string> = {}) {
  mkdirSync(store.taskDir(t.id), { recursive: true });
  await tmux.newSession(t.session, root, { TASK_DIR: store.taskDir(t.id), FAKE_AGENT: t.agent, ...env }, [join(bin, t.agent === 'antigravity' ? 'agy' : t.agent)], async () => {});
  await until(async () => /for shortcuts/.test(await tmux.capture(t.session, 0)), 'the fake agent draws its box', t);
}
const send = (t: T, text: string) => queue.send(store.get(t.id)!, text, { from: sender.id, kind: 'message', holdWhenParked: true });
const block = 'pasted by a person, row after row. '.repeat(90).trim(); // every agent shows it as a placeholder

// Kind 1: the box holds text that Taskboard cannot type back.
for (const agent of ['claude', 'codex'] as const) test(`kind 1, ${agent}: a pasted block of a person is set aside by the agent, the message arrives, and the block comes back`, { timeout: 60000 }, async () => {
  const t = await live(agent);
  try {
    await tmux.paste(t.session, block, false);
    await until(() => /\[Pasted /.test(box(t).shown), 'the placeholder', t);
    const shown = box(t).shown;
    await send(t, 'The message of the task.');
    await loopUntil(() => item(t).state === 'delivered', 'delivered', t);
    await until(() => box(t).text === block, 'the block is back', t);
    assert.equal(box(t).shown, shown);
    assert.deepEqual(submitted(t), ['The message of the task.']);
    await send(t, 'A second message.');
    await loopUntil(() => submitted(t).length === 2, 'the second message', t);
    await until(() => box(t).text === block, 'the block is back again', t);
    assert.deepEqual(submitted(t), ['The message of the task.', 'A second message.'], 'nothing else was submitted, and no turn was stopped');
  } finally { await tmux.killSession(t.session); }
});
test('kind 1, antigravity: a hook gives the message while a block of a person stays in the box, also with a background command', { timeout: 60000 }, async () => {
  const t = await live('antigravity', 'working');
  try {
    await tmux.paste(t.session, block, false);
    await until(() => /\[Pasted /.test(box(t).shown), 'the placeholder', t);
    assert.equal((await send(t, 'First by the model call.')).state, 'queued');
    const call = events.antigravityEvent(t.id, 'PreInvocation', { conversationId: t.sessionId }).output as { injectSteps: { userMessage: string }[] };
    assert.match(call.injectSteps[0].userMessage, /First by the model call\./);
    queue.hookAnswered(t.id, true);
    assert.equal(item(t).state, 'delivered');
    assert.equal((await send(t, 'Second by the end of the turn.')).state, 'queued');
    const stop = events.antigravityEvent(t.id, 'Stop', { conversationId: t.sessionId, fullyIdle: false }).output as { decision: string; reason: string };
    assert.equal(stop.decision, 'continue');
    assert.match(stop.reason, /Second by the end of the turn\./);
    assert.doesNotMatch(stop.reason, /First by/);
    assert.equal(box(t).text, block);
    assert.deepEqual(submitted(t), []);
  } finally { await tmux.killSession(t.session); }
});
test('kind 1, antigravity: a block that Taskboard itself left in the box is removed, and both messages arrive once', { timeout: 60000 }, async () => {
  const t = await live('antigravity');
  try {
    const old = 'A long message that an older version pasted and left. '.repeat(35).trim();
    writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify([{ id: 'old', text: old, kind: 'message', from: sender.id,
      queued: new Date(Date.now() - 3600_000).toISOString(), state: 'failed', tries: 1, typingStartedAt: new Date(Date.now() - 3600_000).toISOString(), blockedAt: new Date().toISOString(),
      reason: `Taskboard did not press Enter. The input box of #${t.num} now also holds other text.` }]));
    await tmux.paste(t.session, old, false);
    await until(() => /\[Pasted text #1 \d+ chars\]/.test(box(t).shown), 'the leftover', t);
    queue.start(); queue.stop();
    await send(t, 'The message behind it.');
    await loopUntil(() => submitted(t).length === 2, 'both messages', t);
    assert.ok(submitted(t)[0].endsWith(old), 'the old message first');
    assert.equal(submitted(t)[1], 'The message behind it.');
    assert.equal(box(t).text, '');
    await queue.tick(); await queue.tick();
    assert.equal(submitted(t).length, 2);
  } finally { await tmux.killSession(t.session); }
});

// Kind 2: the message is in the box and Enter did not submit it.
for (const agent of ['claude', 'codex', 'antigravity'] as const) test(`kind 2, ${agent}: lost Enter keys are noticed, and the message arrives once and never stays in the box`, { timeout: 90000 }, async () => {
  const t = await live(agent, 'idle', { FAKE_DROP_ENTERS: '4' });
  try {
    const text = 'Review the new commit. '.repeat(60).trim();
    await send(t, text);
    await loopUntil(() => submitted(t).length && item(t).state === 'delivered', 'delivered', t, 60000);
    for (let i = 0; i < 3; i++) await queue.tick();
    assert.equal(submitted(t).length, 1);
    assert.ok(submitted(t)[0].endsWith(text));
    assert.equal(box(t).text, '');
  } finally { await tmux.killSession(t.session); }
});

// Kind 3: a question shows.
test('kind 3: no key goes into a question, the supervisors get one notice, and all messages arrive after the answer', { timeout: 60000 }, async () => {
  const t = await live('claude', 'working');
  try {
    await setState(t, { permission: true });
    for (const text of ['One', 'Two', 'Three']) assert.equal((await send(t, text)).state, 'queued');
    const before = read(t, 'input.txt');
    age(t, { queued: new Date(Date.now() - 6 * 60_000).toISOString() });
    for (let i = 0; i < 12; i++) await queue.tick();
    assert.equal(read(t, 'input.txt'), before, 'no key');
    assert.equal(notices(t).length, 1);
    assert.match(queue.deliveryWait(t.id)!.reason, /3 messages wait for #\d+[\s\S]*question or shows a dialog[\s\S]*keeps trying/);
    assert.ok(queue.list(t.id).every(q => q.state === 'queued' && !q.deliveredAt));
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '1');
    await loopUntil(() => queue.list(t.id).every(q => q.state === 'delivered'), 'three messages', t);
    assert.deepEqual(submitted(t), ['PERMISSION_ANSWERED', 'One', 'Two', 'Three']);
    assert.equal(queue.deliveryWait(t.id), undefined);
    assert.equal(notices(t).length, 1);
  } finally { await tmux.killSession(t.session); }
});

// Kind 4: Antigravity with a panel of running commands below its empty box.
test('kind 4: a message to Antigravity arrives while its panel of running commands shows', { timeout: 60000 }, async () => {
  const t = await live('antigravity');
  try {
    await setState(t, { panel: '[02:12:25] tb wait 283 --timeout 3000 running' });
    assert.equal((await send(t, 'Message under the panel.')).state, 'delivered', 'the box is empty, so it goes in at once');
    assert.deepEqual(submitted(t), ['Message under the panel.']);
  } finally { await tmux.killSession(t.session); }
});

// Kind 5: Enter was pressed and nothing shows whether the agent got the message.
const unconfirmed = async (entries?: (t: T) => object[]) => {
  const t = await live('claude');
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  if (entries) {
    const transcript = join(root, `${t.id}.jsonl`);
    writeFileSync(transcript, [{ type: 'user', timestamp: new Date(Date.now() - 3600_000).toISOString(), message: { content: 'first prompt' } }, ...entries(t)].map(e => JSON.stringify(e)).join('\n') + '\n');
    store.update(t.id, { transcript });
  }
  writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify([{ id: 'open', text: 'Did it arrive?', kind: 'message', from: sender.id, queued: since,
    state: 'queued', tries: 1, reason: 'Not confirmed.', typingStartedAt: since, unconfirmed: since }]));
  queue.start(); queue.stop();
  return store.get(t.id)!;
};
test('kind 5: the transcript has the message: it is marked delivered and not typed again', { timeout: 60000 }, async () => {
  const t = await unconfirmed(() => [{ type: 'user', timestamp: new Date(Date.now() - 9 * 60_000).toISOString(), message: { content: 'Did it arrive?' } }]);
  try {
    assert.notEqual(item(t).state, 'delivered');
    await loopUntil(() => item(t).state === 'delivered', 'confirmed', t);
    assert.match(item(t).deliveredBy!, /transcript/);
    assert.deepEqual(submitted(t), []);
  } finally { await tmux.killSession(t.session); }
});
test('kind 5: the transcript does not have the message: it is typed again', { timeout: 60000 }, async () => {
  const t = await unconfirmed(() => []);
  try {
    await loopUntil(() => item(t).state === 'delivered', 'delivered', t);
    assert.equal(submitted(t).length, 1);
    assert.match(submitted(t)[0], /Did it arrive\?$/);
  } finally { await tmux.killSession(t.session); }
});
test('kind 5: without a transcript the message is typed again with a note that it may be a repeat', { timeout: 60000 }, async () => {
  const t = await unconfirmed();
  try {
    await loopUntil(() => item(t).state === 'delivered', 'delivered', t);
    assert.equal(submitted(t).length, 1);
    assert.match(submitted(t)[0], /could not confirm the first delivery[\s\S]*Did it arrive\?$/);
  } finally { await tmux.killSession(t.session); }
});

// Kind 6: the task is archived or set aside.
for (const status of ['parked', 'archived'] as const) test(`kind 6: a message to a ${status} task is kept without a warning and arrives when the task runs again`, { timeout: 60000 }, async () => {
  const n = ++num;
  const t = store.create({ id: `kind-${n}`, num: n, title: 'Fixture', agent: 'claude', status, cwd: root, folder: root, session: `task-${n}`, sessionId: `fixture-${n}`, desc: '' });
  mkdirSync(store.taskDir(t.id), { recursive: true });
  const r = await send(t, 'Read this later.');
  assert.equal(r.state, 'queued');
  assert.match(r.reason!, /keeps this message/);
  age(t, { queued: new Date(Date.now() - 6 * 60_000).toISOString() });
  await queue.tick();
  assert.equal(item(t).state, 'queued');
  assert.equal(queue.deliveryWait(t.id), undefined);
  assert.equal(notices(t).length, 0);
  assert.equal(await tmux.hasSession(t.session), false, 'the message does not start the task');
  await start(t);
  try {
    store.update(t.id, { status: 'idle' });
    await loopUntil(() => item(t).state === 'delivered', 'delivered', store.get(t.id)!);
    assert.ok(submitted(t)[0].endsWith('Read this later.'));
  } finally { await tmux.killSession(t.session); }
});

// The tries stop for a growing time while the box stays the same, and start at once when it changes.
test('back-off: an attached image makes the message wait with fewer and fewer tries, and it arrives when the image is gone', { timeout: 60000 }, async () => {
  assert.deepEqual([1, 2, 3, 4, 20].map(queue.backoffMs), [4000, 8000, 16000, 32000, queue.BACKOFF_MAX_MS]);
  const t = await live('antigravity');
  try {
    await setState(t, { media: 1 });
    await send(t, 'Not with the image.');
    await loopUntil(() => Date.parse(item(t).nextTryAt || '') - Date.now() > 4000, 'a longer pause after the second try', t);
    const tried = item(t).triedAt, next = item(t).nextTryAt;
    for (let i = 0; i < 5; i++) await queue.tick();
    assert.equal(item(t).triedAt, tried, 'no try in the pause');
    assert.equal(item(t).nextTryAt, next);
    assert.deepEqual(submitted(t), []);
    await setState(t, {});
    assert.ok(Date.now() < Date.parse(next!), 'the pause has not ended');
    await loopUntil(() => item(t).state === 'delivered', 'delivered at once', t, 3000);
    assert.deepEqual(submitted(t), ['Not with the image.']);
  } finally { await tmux.killSession(t.session); }
});
test('a hook that ends before it reads the answer does not lose the message', { timeout: 60000 }, async () => {
  const t = await live('claude', 'working');
  try {
    await setState(t, { permission: true });
    await send(t, 'Must not be lost.');
    assert.match(queue.takeForHook(t.id, 'PostToolUse') || '', /Must not be lost/);
    queue.hookAnswered(t.id, false);
    assert.equal(item(t).state, 'queued');
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '1');
    await loopUntil(() => submitted(t).includes('Must not be lost.'), 'delivered by typing', t);
    assert.equal(recovery.read(t.id)?.confirmed ?? true, true);
  } finally { await tmux.killSession(t.session); }
});

// Found on the live system right after the first release of task 287.
test('kind 3: a last reply that ended with a question does not block a message, and the message says that it is not the answer', { timeout: 60000 }, async () => {
  const t = await live('claude');
  try {
    const ask = () => store.update(t.id, { status: 'needs-you', ask: 'Do you want me to check the permit?', statusSource: 'Claude Code Stop hook at 6:46:00 AM.' });
    ask();
    assert.equal((await send(t, 'A permit changed.')).state, 'delivered');
    assert.match(submitted(t)[0], /^\[Taskboard: this message is not the answer of the user[\s\S]*A permit changed\.$/);
    ask();
    await queue.send(store.get(t.id)!, 'Yes, check it.', { from: 'you', kind: 'message' });
    await loopUntil(() => submitted(t).length === 2, 'the message of the user', t);
    assert.equal(submitted(t)[1], 'Yes, check it.');
    // a dialog that a hook reported still blocks every key, also when the screen does not show it
    store.update(t.id, { status: 'needs-you', ask: 'Run: rm', statusSource: 'Claude Code PermissionRequest hook at 6:46:00 AM: Bash.' });
    const before = read(t, 'input.txt');
    assert.equal((await send(t, 'Wait for the dialog.')).state, 'queued');
    assert.equal(read(t, 'input.txt'), before);
  } finally { await tmux.killSession(t.session); }
});
const output = `Build output: \x1b[32mok\x1b[0m\r\tstep one\x04 ${'and more output of the command '.repeat(40)}end`;
for (const agent of ['claude', 'codex', 'antigravity'] as const) test(`kind 2, ${agent}: a message with terminal codes arrives without them, and nothing stays in the box`, { timeout: 60000 }, async () => {
  const t = await live(agent);
  try {
    assert.equal((await send(t, output)).state, 'delivered');
    assert.equal(submitted(t).length, 1);
    assert.match(submitted(t)[0], /^Build output: ok {2}step one and more/);
    assert.equal(box(t).text, '');
  } finally { await tmux.killSession(t.session); }
});
for (const agent of ['claude', 'antigravity'] as const) test(`kind 2, ${agent}: a text with terminal codes that an older version left in the box is removed`, { timeout: 60000 }, async () => {
  const t = await live(agent);
  try {
    const raw = `Build output:\rstep one\x04 ${'and more output of the command '.repeat(40)}end`;
    writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify([{ id: 'odd', text: raw, kind: 'approval', from: 'taskboard',
      queued: new Date().toISOString(), state: 'queued', tries: 3, retries: 3, typingStartedAt: new Date().toISOString(), reason: 'x' }]));
    await tmux.paste(t.session, raw.replace('\x04', ''), false);
    await until(() => (agent === 'claude' ? /\[Pasted text #1 \+1 line\]/ : /\[Pasted text #1 \d+ chars\]/).test(box(t).shown), 'the leftover', t);
    queue.start(); queue.stop();
    await loopUntil(() => item(t).state === 'delivered', 'delivered', t);
    assert.equal(submitted(t).length, 1);
    assert.match(submitted(t)[0], /^Build output: step one and more/);
    assert.equal(box(t).text, '');
  } finally { await tmux.killSession(t.session); }
});
for (const agent of ['claude', 'antigravity'] as const) test(`kind 1, ${agent}: a box with only blank rows takes a short and a long message`, { timeout: 60000 }, async () => {
  const t = await live(agent);
  try {
    const long = 'A long message after blank rows. '.repeat(50).trim();
    for (const text of ['A short message.', long]) {
      await tmux.paste(t.session, '\n\n', false);
      await until(() => box(t).text === '\n\n', 'the blank rows', t);
      assert.equal((await send(t, text)).state, 'delivered');
      assert.equal(submitted(t).at(-1)!.trim(), text);
      assert.equal(box(t).text, '');
    }
    assert.equal(submitted(t).length, 2);
  } finally { await tmux.killSession(t.session); }
});
test('a leftover of Taskboard goes away without a new message, and a paste of a person stays', { timeout: 60000 }, async () => {
  const t = await live('antigravity'), p = await live('antigravity');
  try {
    const old = 'An old message that expired and stayed in the box. '.repeat(40).trim();
    for (const x of [t, p]) writeFileSync(join(store.taskDir(x.id), 'message-queue.json'), JSON.stringify([{ id: 'gone', text: old, kind: 'message', from: 'taskboard',
      queued: new Date().toISOString(), state: 'expired', tries: 1, typingStartedAt: new Date().toISOString(), reason: 'x' }]));
    queue.start(); queue.stop();
    await tmux.paste(t.session, old, false);
    await tmux.paste(p.session, block, false);
    await until(() => /\[Pasted /.test(box(t).shown) && /\[Pasted /.test(box(p).shown), 'both placeholders', t);
    await loopUntil(() => box(t).text === '', 'the leftover is gone', t);
    for (let i = 0; i < 5; i++) { await queue.tick(); await wait(600); }
    assert.equal(box(p).text, block);
    assert.deepEqual([...submitted(t), ...submitted(p)], []);
  } finally { await tmux.killSession(t.session); await tmux.killSession(p.session); }
});
test('kind 4, claude: a session title that fills the rule above the box does not hide the box', { timeout: 60000 }, async () => {
  const t = await live('claude');
  try {
    await setState(t, { title: ' New file in your Taskboard inbox. Read it before continuing if relevant: - /Users/x/t (Br… ─' });
    assert.equal((await send(t, 'Message under a long title.')).state, 'delivered');
    assert.deepEqual(submitted(t), ['Message under a long title.']);
  } finally { await tmux.killSession(t.session); }
});
test('kind 4, claude: a list of background agents below the box does not hide the box', { timeout: 60000 }, async () => {
  const t = await live('claude');
  try {
    await setState(t, { footer: ['  Opus 5.5 · 5h – · week 64%', '  ⏵⏵ auto mode on · 4 background tasks · ↓ to manage', '', '  ⏺ main', ...Array.from({ length: 5 }, (_, i) => `  ◯ general-purpose  Helper ${i}`)] });
    assert.equal((await send(t, 'Message with helpers.')).state, 'delivered');
    assert.deepEqual(submitted(t), ['Message with helpers.']);
  } finally { await tmux.killSession(t.session); }
});
