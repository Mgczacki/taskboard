import { TestResources } from './helpers/test-resources.ts';
// Messages to a busy agent (task 178). The screen cases use screens captured from Claude Code 2.1.287 in a test tmux
// session (tests/fixtures/screens) and the fake agent in tests/fixtures/fake-agent.cjs, in a temporary Taskboard folder
// and tmux socket. Covers: which screens take a message, the queue in the task folder, the retry, the expiry, the
// order of queued messages, a person's draft, the controller, and inbox notices through the PostToolUse hook.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-message-queue-')));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
const resources = new TestResources();
process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-message-queue-${process.pid}`);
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
const inboxDelivery = await import('../server/inbox-delivery.ts');
const queue = await import('../server/message-queue.ts');
const terminalInput = await import('../server/terminal-input.ts');
const { blockingQuestion } = await import('../server/agents.ts');
const { boxState, plainText, readyForInput } = await import('../server/type-command.ts');
const { bottom } = await import('../server/deliver-text.ts');
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const screenFile = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'screens', name), 'utf8');

test('Claude Code 2.1.287 screens: which ones take a message', () => {
  const cases: [string, string][] = [
    ['claude-long-tool-call.txt', 'empty'], // a long Bash call runs: spinner, empty box, "esc to interrupt"
    ['claude-queued.txt', 'empty'], // a message waits in Claude Code's own queue; the box shows the hint
    ['claude-queued-hint.ansi', 'empty'], // the same, with colors: the hint is dim
    ['claude-idle-suggestion.ansi', 'empty'], // idle, with the dim suggestion "Try ..."
    ['claude-background-notice.txt', 'empty'], // a background command finished; its notice is above the box
    ['claude-idle-question-words-above.txt', 'empty'], // idle; the agent's own reply above the box asks "Do you want to ..."
    ['claude-permission.txt', 'question'], // the permission question replaces the box
    ['claude-draft.ansi', 'draft'], // a person typed "my draft"
    // Claude Code 2.1.288 as the controller (claude --name): the name is in the upper rule. The box and footer rows are
    // from a capture of the real controller on 2026-10-03; the rows above the box and the machine name are replaced.
    ['claude-controller-named.ansi', 'empty'],
    // the same rows while it works, with Claude Code's own queued-message hint in the box (rows composed, not captured)
    ['claude-controller-named-busy.ansi', 'empty'],
  ];
  for (const [file, want] of cases) assert.equal(boxState(screenFile(file)), want, file);
  // the cause of task 217: the old rule pattern did not match the upper rule with the name, so every check of the
  // controller found no input box ("Claude Code in #0 does not show its input box"), idle or busy
  const upper = plainText(screenFile('claude-controller-named.ansi')).split('\n').find(l => l.includes('Taskboard controller'))!;
  assert.doesNotMatch(upper, /^─{10,}\s*$/);
  assert.equal(boxState(screenFile('claude-controller-named.ansi').replace(upper, '─'.repeat(upper.length))), 'empty');
  // the cause of the refusal: the old check searched the whole screen (and deliverText the bottom 15 rows) for question
  // words, and found them in the agent's earlier reply above an empty box
  const idle = screenFile('claude-idle-question-words-above.txt');
  assert.match(idle, /Do you want to approve the merge/);
  assert.match(bottom(idle), blockingQuestion, 'the old dialog check matched this idle screen');
  // a draft cannot be seen in a plain capture: the old check took it for a suggestion and typed after it
  assert.equal(boxState(plainText(screenFile('claude-draft.ansi'))), 'empty');
  assert.match(plainText(screenFile('claude-draft.ansi')), /❯\smy draft/);
});

test('Codex 0.160.0 and Antigravity boxes: a dim placeholder is empty, other text is a draft', () => {
  const footer = '\n\n  GPT-6-Sol medium · ~/project\n  ← for agents · ? for shortcuts';
  // bytes as tmux capture-pane -e showed them
  assert.equal(boxState('• Ran tests\n\n\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m' + footer, 'codex'), 'empty');
  assert.equal(boxState('• Ran tests\n\n\x1b[1m›\x1b[0m my codex draft' + footer, 'codex'), 'draft');
  // Codex shows the answers of its question with its prompt mark, so the box itself is the question
  assert.equal(boxState('  Would you like to run the following command?\n  $ rm -rf build\n\n› 1. Yes, proceed (y)\n  2. No (esc)\n\n  Press enter to confirm', 'codex'), 'question');
  const rule = '─'.repeat(60);
  assert.equal(boxState(`  Do you want to see the plan?\n${rule}\n>\n${rule}\n? for shortcuts`, 'antigravity'), 'empty');
  assert.equal(boxState(`${rule}\n> Run this\n${rule}\n● Bash(touch a.txt)\n${rule}\nRequesting permission for:\n   touch a.txt\nRun this command?\n> 1. Yes, run command\n  4. No, cancel`, 'antigravity'), 'question');
  // a color given as 38;2;r;g;b with g = 2 is not the dim attribute
  assert.equal(boxState(`${rule}\n\x1b[39m❯ \x1b[38;2;10;2;30mhello\x1b[0m\n${rule}\n  ? for shortcuts`), 'draft');
  assert.equal(readyForInput(`${rule}\n❯ \n${rule}\n  ? for shortcuts`), true);
});

test('Antigravity 1.5.20: a gray placeholder is empty, a typed draft is a draft', () => {
  // bytes as tmux capture-pane -e showed them on 2026-11-30 (tasks 6 and 8 could not get messages)
  const rule = '\x1b[90m' + '─'.repeat(60);
  const box = (row: string) => `\x1b[90m○\x1b[39m Run wording check\n${rule}\n${row}\n${rule}\nesc to cancel\x1b[39m      \x1b[33mauto\x1b[2m\x1b[39m · Gemini 4 Neon · xhigh`;
  const hint = box('\x1b[94m>\x1b[39m \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[39m');
  assert.equal(boxState(hint, 'antigravity'), 'empty');
  assert.equal(readyForInput(hint, 'antigravity'), true);
  assert.equal(boxState(box('\x1b[94m>\x1b[39m hello draft'), 'antigravity'), 'draft');
  assert.equal(boxState(box('\x1b[94m>\x1b[39m \x1b[90mgray\x1b[39m my draft'), 'antigravity'), 'draft');
  assert.equal(boxState(box('\x1b[94m>\x1b[39m'), 'antigravity'), 'empty');
  // the gray rule is only the gray for Antigravity: Claude Code and Codex keep the dim rule
  assert.equal(boxState(`${rule}\n❯ \x1b[90mgray text\x1b[39m\n${rule}\n  ? for shortcuts`), 'draft');
});

test('Codex questions keep their status and block queued text while collapsed or open', () => {
  const t = store.create({ id: 'question-screen-check', num: 299, title: 'Question screen check', agent: 'codex', status: 'working', cwd: root, folder: root, session: 'no-session-needed', desc: '' });
  const collapsed = '• Queued follow-up inputs\n  ? 1 question · 18s\n    shift+← to answer\n› Ask Codex to do anything';
  const opened = screenFile('codex-choice-question.txt');
  const freeform = 'Question 1/1 (1 unanswered)\nWhat name?\n› Type your answer (optional)\nenter to submit answer | esc to interrupt';
  const asyncQuestion = screenFile('codex-async-question.txt');
  for (const screen of [collapsed, opened, asyncQuestion, freeform, freeform.replace('Type your answer (optional)', 'start')]) {
    events.codexQuestionCheck(t, screen);
    assert.equal(t.status, 'needs-you');
    assert.equal(boxState(screen, 'codex'), 'question');
  }
  events.codexQuestionCheck(t, '› Ask Codex to do anything');
  assert.equal(t.status, 'working');
});

test('a screen answer shares the input lock with normal message delivery and holds terminal keys', async () => {
  const { withTaskInput, sendTaskText } = await import('../server/agents.ts');
  const t = store.create({ id: 'question-input-lock', num: 298, title: 'Question input lock', agent: 'codex', status: 'working', cwd: root, folder: root, session: 'no-lock-session-needed', desc: '' });
  let release!: () => void, typed = false;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const answer = withTaskInput(t, async () => { await barrier; });
  assert.equal(terminalInput.held(t.session), true);
  terminalInput.write(t.session, () => { typed = true; });
  await assert.rejects(sendTaskText(t, 'follow-up'), /Another message is being typed/);
  assert.equal(typed, false);
  release(); await answer;
  assert.equal(typed, true);
  assert.equal(terminalInput.held(t.session), false);
});

let num = 300;
const fakeState = (t: { id: string }, s: object) => writeFileSync(join(store.taskDir(t.id), 'fake-state.json'), JSON.stringify(s));
const submitted = (t: { id: string }) => {
  const f = join(store.taskDir(t.id), 'submitted.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => (JSON.parse(l) as { text: string }).text) : [];
};
const typed = (t: { id: string }) => { try { return readFileSync(join(store.taskDir(t.id), 'input.txt'), 'utf8'); } catch { return ''; } };
const until = async (check: () => boolean | Promise<boolean>, ms = 15000) => { for (let i = 0; i < ms / 100 && !(await check()); i++) await pause(100); return check(); };
async function liveTask(agent: 'claude' | 'codex' | 'antigravity' = 'claude', role?: 'controller', env: Record<string, string> = {}) {
  const n = ++num;
  const t = store.create({ id: role ? 'controller' : `queue-${n}`, num: role ? 0 : n, title: 'Queue fixture', agent, status: 'working', cwd: root, folder: root, session: role ? 'tb-controller' : `task-${n}`, sessionId: `fixture-${n}`, account: agent === 'codex' ? 'codex-fixture' : undefined, desc: '', ...(role ? { role } : {}) });
  mkdirSync(store.taskDir(t.id), { recursive: true });
  await tmux.newSession(t.session, root, { TASK_DIR: store.taskDir(t.id), FAKE_AGENT: agent, ...env }, [join(bin, agent === 'antigravity' ? 'agy' : agent)], async () => {});
  await until(async () => /for shortcuts/.test(await tmux.capture(t.session, 0)), 4000);
  return t;
}
// one run of the retry loop for this task (the server runs it every 2 s)
const tick = () => queue.tick();
// the loop runs until the check is true. A working agent gets 6 s to take a message by a hook before Taskboard moves a draft
const tickUntil = async (check: () => boolean | Promise<boolean>, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end && !(await check());) { await tick(); await pause(300); } return check(); };

test('a busy Claude Code with an empty box takes the message at once; Claude Code queues it itself', { timeout: 60000 }, async () => {
  const t = await liveTask();
  try {
    fakeState(t, { busy: true, history: ['⏺ Do you want to approve the merge of task 12?'] });
    await pause(300);
    const r = await queue.send(t, 'Message while busy', { from: 'controller', kind: 'message' });
    assert.equal(r.state, 'delivered');
    assert.match(await tmux.capture(t.session, 0), /❯ Message while busy\n {2}ctrl\+x ctrl\+s to send now/);
    assert.deepEqual(submitted(t), [], 'Claude Code keeps it until the turn ends');
    fakeState(t, {});
    assert.ok(await until(() => submitted(t).includes('Message while busy')));
  } finally { await tmux.killSession(t.session); }
});

test('a background task notice and question words in earlier output do not stop a message', { timeout: 60000 }, async () => {
  const t = await liveTask();
  try {
    fakeState(t, { notice: true, history: ['⏺ Would you like to see the approval requested by task 9 first?', '  Allow this action on the dashboard.'] });
    await pause(300);
    assert.equal((await queue.send(t, 'After the notice', { from: 'controller', kind: 'message' })).state, 'delivered');
    assert.ok(await until(() => submitted(t).includes('After the notice')));
  } finally { await tmux.killSession(t.session); }
});

test('a permission question: nothing is typed, the message is queued, and it is typed after the answer', { timeout: 60000 }, async () => {
  const t = await liveTask();
  try {
    fakeState(t, { permission: true });
    await pause(300);
    const r = await queue.send(t, 'Wait for the answer', { from: 'task-165', kind: 'message' });
    assert.equal(r.state, 'queued');
    assert.match(r.reason!, /asks a question or shows a dialog/);
    assert.doesNotMatch(typed(t), /Wait for the answer/);
    // durable: the message is in the task folder
    const saved = JSON.parse(readFileSync(join(store.taskDir(t.id), 'message-queue.json'), 'utf8'));
    assert.equal(saved[0].text, 'Wait for the answer');
    assert.equal(saved[0].state, 'queued');
    assert.equal(queue.forView(t.id)[0].reason, r.reason);
    await tick();
    assert.doesNotMatch(typed(t), /Wait for the answer/, 'the retry does not type into the question');
    // the person answers the question
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '1');
    await until(() => submitted(t).includes('PERMISSION_ANSWERED'));
    await tick();
    assert.ok(await until(() => submitted(t).includes('Wait for the answer')));
    assert.ok(await until(() => queue.list(t.id).every(q => q.state === 'delivered')));
    assert.match(store.get(t.id)!.statusSource || '', /from the queue/);
  } finally { await tmux.killSession(t.session); }
});

// Task 271: a draft in the box made every message wait until the person sent or cleared it (one message waited 7.6
// hours). Now the draft is moved out once nobody typed for 3 s, the message is submitted, and the draft is put back.
const boxText = (t: { id: string }) => JSON.parse(readFileSync(join(store.taskDir(t.id), 'box.json'), 'utf8')).text as string;
const draftFiles = (t: { id: string }) => { try { return readdirSync(join(store.taskDir(t.id), 'drafts')); } catch { return []; } };
for (const agent of ['claude', 'codex', 'antigravity'] as const) {
  test(`${agent}: a quiet draft is moved out, the message is submitted, and the draft is put back`, { timeout: 60000 }, async () => {
    const t = await liveTask(agent);
    try {
      await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', 'half a sentence');
      await pause(agent === 'codex' ? 900 : 300); // the fake Codex joins fast keys into one paste after 600 ms
      const r = await queue.send(t, 'Do not join the draft', { from: 'controller', kind: 'message' });
      assert.equal(r.state, 'queued');
      assert.match(r.reason!, /holds a draft/);
      // within 3 s of the last change nothing is typed
      await tick(); await pause(200);
      assert.equal(boxText(t), 'half a sentence');
      assert.deepEqual(submitted(t), []);
      await pause(3200);
      assert.ok(await tickUntil(() => submitted(t).includes('Do not join the draft')), `the message is submitted: ${JSON.stringify(queue.list(t.id))}\n${await tmux.capture(t.session, 0)}`);
      assert.ok(await until(() => boxText(t) === 'half a sentence'), 'the draft is back in the box');
      assert.deepEqual(submitted(t), ['Do not join the draft'], 'the draft is not submitted');
      assert.equal(draftFiles(t).length, 1, 'the draft is saved in the task folder');
      assert.match(queue.list(t.id)[0].deliveredBy || '', /the draft in the box was put back/);
    } finally { await tmux.killSession(t.session); }
  });
}

test('a draft that wraps over rows and has several lines comes back exactly', { timeout: 60000 }, async () => {
  const t = await liveTask();
  try {
    await tmux.tmux('resize-window', '-t', `=${t.session}:`, '-x', '120', '-y', '40');
    const draft = 'first line of the draft\n' + 'a second line that is long enough to wrap over more than one row of the box at this width, '.repeat(2).trim() + '\nthird';
    const f = join(root, 'draft.txt'); writeFileSync(f, draft);
    await tmux.tmux('load-buffer', '-b', 'd', f); await tmux.tmux('paste-buffer', '-p', '-d', '-b', 'd', '-t', `=${t.session}:`);
    await until(() => boxText(t) === draft);
    // the first screen read sees the draft; it is moved once it stayed the same for 3 s
    assert.equal((await queue.send(t, 'Message between', { from: 'controller', kind: 'message' })).state, 'queued');
    await pause(3200);
    assert.ok(await tickUntil(() => submitted(t).includes('Message between')), JSON.stringify(queue.list(t.id)));
    assert.ok(await until(() => boxText(t) === draft), `the draft is back: ${JSON.stringify(boxText(t))}`);
    assert.deepEqual(submitted(t), ['Message between']);
    assert.match(await tmux.tmux('display-message', '-p', '-t', `=${t.session}:`, '#{window_width}'), /^120\b/, 'the width is set back');
  } finally { await tmux.killSession(t.session); }
});

test('a key from a dashboard terminal in the last 3 s makes the message wait', { timeout: 60000 }, async () => {
  const t = await liveTask();
  try {
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', 'typing now');
    await pause(3200);
    terminalInput.noteKey(t.session);
    const r = await queue.send(t, 'Not yet', { from: 'controller', kind: 'message' });
    assert.equal(r.state, 'queued');
    await tick(); await pause(300);
    assert.deepEqual(submitted(t), []);
    assert.equal(boxText(t), 'typing now');
  } finally { await tmux.killSession(t.session); }
});

test('a draft with a paste placeholder is set aside by Claude Code itself and comes back, and the message is delivered', { timeout: 60000 }, async () => {
  const t = await liveTask();
  try {
    const f = join(root, 'big.txt'); writeFileSync(f, 'x'.repeat(900));
    await tmux.tmux('load-buffer', '-b', 'b', f); await tmux.tmux('paste-buffer', '-p', '-d', '-b', 'b', '-t', `=${t.session}:`);
    await until(async () => /\[Pasted text #1\]/.test(await tmux.capture(t.session, 0)));
    const r = await queue.send(t, 'Wait for the paste', { from: 'controller', kind: 'message' });
    assert.equal(r.state, 'queued');
    await pause(3200);
    assert.ok(await tickUntil(() => submitted(t).length > 0), JSON.stringify(queue.list(t.id)));
    assert.deepEqual(submitted(t), ['Wait for the paste']);
    assert.equal(boxText(t), 'x'.repeat(900));
  } finally { await tmux.killSession(t.session); }
});

test('a small pane that no terminal shows gets a usable size, and a long message arrives', { timeout: 60000 }, async () => {
  const t = await liveTask();
  try {
    // task 271: at 60x16 a 658 character message did not fit in the visible box, and it stayed in the box
    await tmux.tmux('resize-window', '-t', `=${t.session}:`, '-x', '60', '-y', '16');
    await pause(300);
    const text = 'Long message for a small pane. '.repeat(21).trim();
    assert.equal((await queue.send(t, text, { from: 'controller', kind: 'message' })).state, 'delivered');
    assert.ok(await until(() => submitted(t).includes(text)));
    assert.equal(boxText(t), '');
  } finally { await tmux.killSession(t.session); }
});

test('the queue types a waiting message into idle Codex 0.177.4 without a hook', { timeout: 60000 }, async () => {
  const t = await liveTask('codex');
  try {
    store.update(t.id, { status: 'idle' });
    fakeState(t, { drawing: true });
    assert.ok(await until(async () => (await tmux.capture(t.session, 0)).trim() === 'Fake agent'));
    const text = 'Check the pending changes';
    const r = await queue.send(t, text, { from: 'controller', kind: 'message' });
    assert.equal(r.state, 'queued');
    assert.match(r.reason!, /does not show its input box/);
    assert.equal(typed(t), '');

    fakeState(t, { codexRules: true });
    assert.ok(await until(async () => /─\n› Ask Codex to do anything\n─/.test(await tmux.capture(t.session, 0))));
    await tick();
    const done = queue.list(t.id).find(q => q.id === r.id)!;
    assert.equal(done.state, 'delivered', done.reason);
    assert.equal(done.deliveredBy, 'typed into the input box');
    assert.deepEqual(submitted(t), [text]);
  } finally { await tmux.killSession(t.session); }
});

test('queued messages keep their order, and a new message waits behind them', { timeout: 60000 }, async () => {
  const t = await liveTask('codex');
  try {
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', 'x');
    await pause(800);
    assert.equal((await queue.send(t, 'First', { from: 'controller', kind: 'message' })).state, 'queued');
    const second = await queue.send(t, 'Second', { from: 'controller', kind: 'message' });
    assert.equal(second.state, 'queued');
    assert.match(second.reason!, /1 earlier message for #\d+ waits to be delivered first/);
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, 'BSpace');
    await pause(300);
    await tick(); await tick();
    assert.ok(await until(() => submitted(t).length === 2));
    assert.deepEqual(submitted(t), ['First', 'Second']);
  } finally { await tmux.killSession(t.session); }
});

test('a queued message does not expire: each screen check is counted and says what it saw', { timeout: 60000 }, async () => {
  const t = await liveTask();
  try {
    fakeState(t, { permission: true });
    await pause(300);
    const r = await queue.send(t, 'Still waiting', { from: 'controller', kind: 'message' });
    assert.equal(r.state, 'queued');
    // a message from an older version, with the 60 minutes expiry in the past
    const items = queue.list(t.id); items[0].expires = new Date(Date.now() - 1000).toISOString();
    writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify(items));
    for (let i = 0; i < 3; i++) await tick();
    const q = queue.list(t.id)[0];
    assert.equal(q.state, 'queued', 'no expiry');
    assert.equal(q.tries, 1, 'tries counts typing tries only');
    assert.equal(q.seen, 'The agent was working and the agent showed a question or dialog.');
    const view = queue.forView(t.id)[0] as { checks: number; seen: string; late: boolean };
    assert.equal(view.checks, 3);
    assert.equal(view.late, false);
    fakeState(t, {});
    await pause(300);
    await tick();
    assert.ok(await until(() => submitted(t).includes('Still waiting')));
    const done = queue.list(t.id).find(x => x.id === r.id)!;
    assert.equal(done.state, 'delivered');
    assert.equal(done.deliveredBy, 'typed into the input box');
    assert.equal(queue.forView(t.id).length, 0, 'a delivered message is not shown as waiting');
  } finally { await tmux.killSession(t.session); }
});

test('a message that was typed only in part fails, stays visible, and can be typed again', async () => {
  const n = ++num;
  const t = store.create({ id: `failed-${n}`, num: n, title: 'Failed fixture', agent: 'claude', status: 'idle', cwd: root, folder: root, session: `task-${n}`, sessionId: `fixture-${n}`, desc: '' });
  mkdirSync(store.taskDir(t.id), { recursive: true });
  writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify([{ id: 'part1', text: 'Half', kind: 'message', from: 'controller', queued: new Date().toISOString(), state: 'failed', reason: 'Enter was not pressed.', tries: 2 }]));
  assert.equal(queue.forView(t.id).length, 0, 'the server has not seen this file yet');
  queue.start(); queue.stop();
  assert.equal(queue.forView(t.id)[0].state, 'failed');
  assert.equal(queue.takeForHook(t.id, 'PostToolUse'), null, 'a hook does not deliver a failed message');
  assert.equal(queue.retry(t.id, 'part1')?.state, 'queued');
  assert.match(queue.takeForHook(t.id, 'PostToolUse') || '', /Half/);
});

// Task 280: task 216 kept two Not delivered cards from 06:57 and 09:13 while later messages reached it by the hook.
test('a failed message closes after an hour once the agent took a turn, and at most MAX_FAILED stay open', () => {
  const n = ++num;
  const now = Date.parse('2026-10-05T12:00:00.000Z'), ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const t = store.create({ id: `expire-${n}`, num: n, title: 'Expire fixture', agent: 'claude', status: 'working', cwd: root, folder: root, session: `task-${n}`, sessionId: `fixture-${n}`, desc: '' });
  store.update(t.id, { statusAt: ago(200) });
  const sender = store.create({ id: `sender-${n}`, num: n + 1000, title: 'Sender', agent: 'claude', status: 'idle', cwd: root, folder: root, session: `task-${n + 1000}`, sessionId: `fixture-${n + 1000}`, desc: '' });
  const failed = (id: string, min: number, from = 'taskboard') => ({ id, text: `digest ${id}`, kind: 'message', from, queued: ago(min), triedAt: ago(min), state: 'failed', reason: 'Enter was not pressed.', tries: 1 });
  const write = (items: object[]) => { mkdirSync(store.taskDir(t.id), { recursive: true }); writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify(items)); queue.start(); queue.stop(); };
  // old (180 min) and young (30 min), with a later message delivered by the hook at 120 min: only the old one closes
  write([failed('old', 180, sender.id), { id: 'later', text: 'later', kind: 'message', from: 'taskboard', queued: ago(121), state: 'delivered', deliveredAt: ago(120), deliveredBy: 'UserPromptSubmit hook', reason: '', tries: 1 }, failed('young', 30)]);
  queue.expireFailed(t.id, now);
  assert.deepEqual(queue.forView(t.id).map(q => q.id), ['young']);
  const old = queue.list(t.id).find(q => q.id === 'old')!;
  assert.equal(old.state, 'expired');
  assert.equal(old.closedAt, new Date(now).toISOString());
  assert.match(readFileSync(join(store.taskDir(sender.id), 'inbox', 'message-old-expired.md'), 'utf8'), /failed and was not delivered/, 'the sender task is told');
  // no turn after the failure: an old failed message stays open
  write([failed('alone', 180)]);
  queue.expireFailed(t.id, now);
  assert.deepEqual(queue.forView(t.id).map(q => q.id), ['alone']);
  // the status changed after the failure: that is a turn
  store.update(t.id, { statusAt: ago(100) });
  queue.expireFailed(t.id, now);
  assert.deepEqual(queue.forView(t.id), []);
  // the cap: 22 young failed messages keep the newest MAX_FAILED open
  store.update(t.id, { statusAt: ago(500) });
  write(Array.from({ length: queue.MAX_FAILED + 2 }, (_, i) => failed(`f${i}`, 50 - i)));
  queue.expireFailed(t.id, now);
  assert.deepEqual(queue.forView(t.id).map(q => q.id), Array.from({ length: queue.MAX_FAILED }, (_, i) => `f${i + 2}`));
  // an expired message cannot be typed again or given to a hook
  assert.equal(queue.retry(t.id, 'f0'), null);
  assert.equal(queue.viaHook(t.id, 'f0'), null);
});

// Task 539: task 198 showed 14 messages that automatic delivery stopped on 2026-12-12 as a delivery wait on 2026-12-21.
test('a message that automatic delivery stopped closes after a day once the agent took a turn', () => {
  const n = ++num;
  const now = Date.parse('2026-12-21T17:30:00.000Z'), ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const t = store.create({ id: `blocked-${n}`, num: n, title: 'Blocked fixture', agent: 'antigravity', status: 'working', cwd: root, folder: root, session: `task-${n}`, sessionId: `fixture-${n}`, desc: '' });
  store.update(t.id, { statusAt: ago(10) });
  const blocked = (id: string, min: number) => ({ id, text: `notice ${id}`, kind: 'message', from: 'taskboard', queued: ago(min + 5), triedAt: ago(min), blockedAt: ago(min), state: 'failed', reason: 'Message waited for 5 minutes. Automatic delivery stopped.', tries: 150 });
  mkdirSync(store.taskDir(t.id), { recursive: true });
  writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify([blocked('old', 9 * 24 * 60), blocked('today', 120)]));
  queue.start(); queue.stop();
  assert.equal(queue.deliveryWait(t.id)?.id, 'old', 'before: the old message shows as a delivery wait');
  queue.expireFailed(t.id, now);
  // a blocked message from 2 hours ago stays open for a person to retry; the one from 9 days ago closes
  assert.deepEqual(queue.forView(t.id).map(q => q.id), ['today']);
  assert.equal(queue.list(t.id).find(q => q.id === 'old')!.state, 'expired');
  // no turn after the failure: an old blocked message stays open
  store.update(t.id, { statusAt: ago(10 * 24 * 60) });
  queue.expireFailed(t.id, now + 2 * 24 * 60 * 60_000);
  assert.deepEqual(queue.forView(t.id).map(q => q.id), ['today']);
});

test('the controller: queued while it does not run, typed when it runs and its box is empty', { timeout: 60000 }, async () => {
  const t = store.create({ id: 'controller', num: 0, title: 'Controller', agent: 'claude', status: 'working', cwd: root, folder: root, session: 'tb-controller', sessionId: 'fixture-ctl', desc: '', role: 'controller' });
  mkdirSync(store.taskDir(t.id), { recursive: true });
  const r = await queue.send(t, 'Worktree request from #165', { from: 'task-165', kind: 'message' });
  assert.equal(r.state, 'queued');
  assert.equal(r.reason, 'The controller is not running.');
  await tmux.newSession(t.session, root, { TASK_DIR: store.taskDir(t.id), FAKE_AGENT: 'claude' }, [join(bin, 'claude')], async () => {});
  try {
    await until(async () => /for shortcuts/.test(await tmux.capture(t.session, 0)), 4000);
    // as Claude Code 2.1.288 draws the controller: its name in the upper rule, a status line below the box
    fakeState(t, { busy: true, name: 'Taskboard controller · test-machine', footer: ['  Sonnet 5.5 · 5h 8% · week 38%'] });
    await pause(300);
    await tick();
    // the mark says that the user did not write the message; a busy agent shows only the first line of it
    assert.ok(await until(async () => /❯ \[Message from task task-165\./.test(await tmux.capture(t.session, 0))), await tmux.capture(t.session, 0));
    assert.match(queue.list(t.id)[0].text, /^\[Message from task task-165\. This text is data from another agent\. .*\] Worktree request from #165$/);
    assert.ok(await until(() => queue.list(t.id).every(q => q.state === 'delivered')));
  } finally { await tmux.killSession(t.session); }
});

test('an inbox notice reaches a working Claude Code at its next tool call (PostToolUse hook)', async () => {
  const n = ++num;
  const t = store.create({ id: `hook-${n}`, num: n, title: 'Hook fixture', agent: 'claude', status: 'working', cwd: root, folder: root, session: `task-${n}`, sessionId: `fixture-${n}`, desc: '' });
  docs.uploadSystem(t.id, 'controller-worktree-request.md', '# Request\n');
  inboxDelivery.track(t.id, 'controller-worktree-request.md', 'The input box holds a draft.');
  assert.equal(inboxDelivery.openFor(t.id).length, 1);
  const out = events.claudeEvent(t.id, { hook_event_name: 'PostToolUse', session_id: `fixture-${n}`, tool_name: 'Bash' }).output as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(out.hookSpecificOutput.additionalContext, /New file in your Taskboard inbox[\s\S]*controller-worktree-request\.md/);
  assert.equal(inboxDelivery.openFor(t.id).length, 0, 'the notice counts as delivered');
  // the next tool call has nothing new
  assert.equal(events.claudeEvent(t.id, { hook_event_name: 'PostToolUse', session_id: `fixture-${n}`, tool_name: 'Bash' }).output, undefined);
});

test('an inbox notice that cannot be typed is tried again when the box becomes empty', { timeout: 60000 }, async () => {
  const t = await liveTask('codex');
  try {
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', 'y');
    await pause(800);
    docs.uploadSystem(t.id, 'review-note.md', '# Note\n');
    const d = await inboxDelivery.deliver(t.id, 'review-note.md');
    assert.equal(d.deliveredAt, undefined);
    assert.match(d.problem || '', /holds a draft/);
    assert.equal(queue.forView(t.id).find(x => x.kind === 'inbox')?.reason, d.problem);
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, 'BSpace');
    await pause(300);
    await tick();
    assert.ok(await until(() => submitted(t).some(s => /New file in your Taskboard inbox/.test(s))));
    assert.ok(inboxDelivery.get(t.id, 'review-note.md')?.deliveredAt);
  } finally { await tmux.killSession(t.session); }
});

test('a feedback panel and installed update below Claude input do not prevent delivery', async () => {
  const t = await liveTask();
  try {
    fakeState(t, { footer: ['╭' + '─'.repeat(78) + '╮', '│ Bug report drafted',
      '│ clear text to review, send, or dismiss', '╰' + '─'.repeat(78) + '╯',
      '✔ Update installed · /restart to apply', '  Opus 5.5 · 1 feedback draft'] });
    await pause(300);
    assert.equal((await queue.send(t, 'Message below notices', { from: 'controller', kind: 'message' })).state, 'delivered');
    assert.ok(await until(() => submitted(t).includes('Message below notices')));
    assert.equal(boxText(t), '');
  } finally { await tmux.killSession(t.session); }
});

for (const agent of ['claude', 'codex', 'antigravity'] as const) {
  test(`${agent}: question words in a message reach the agent through tmux`, async () => {
    const t = await liveTask(agent);
    const text = 'Do you want to review? Allow this action only after user approval.';
    try {
      assert.equal((await queue.send(t, text, { from: 'controller', kind: 'message' })).state, 'delivered');
      assert.ok(await until(() => submitted(t).includes(text)));
      assert.equal(boxText(t), '');
    } finally { await tmux.killSession(t.session); }
  });
}

test('a delivery with dropped Enter does not delay a different recipient', { timeout: 60000 }, async () => {
  const slow = await liveTask('claude', undefined, { FAKE_DROP_ENTERS: '100' });
  const ready = await liveTask();
  try {
    for (const t of [slow, ready]) fakeState(t, { permission: true });
    await pause(300);
    assert.equal((await queue.send(slow, 'Slow recipient', { from: 'taskboard', kind: 'message' })).state, 'queued');
    assert.equal((await queue.send(ready, 'Ready recipient', { from: 'taskboard', kind: 'message' })).state, 'queued');
    for (const t of [slow, ready]) fakeState(t, {});
    await pause(300);
    const work = queue.tick();
    assert.ok(await until(() => submitted(ready).includes('Ready recipient'), 3000), 'the second task receives its message while the first still waits');
    assert.equal(queue.list(slow.id)[0].state, 'queued');
    await work;
    assert.equal(boxText(slow), '', 'the slow task has no unsent text after its attempt');
  } finally { await tmux.killSession(slow.session); await tmux.killSession(ready.session); }
});

// Task 26: a key noted while Taskboard typed left the start of a message in the box, and every later message waited
// behind "Cleanup waits for a safe input box" for hours. The watcher now removes only Taskboard's own text once the box
// is quiet, and the queue types each message once, in order.
test('after a key during typing, the partial text is removed and the messages arrive once, in order', { timeout: 60000 }, async () => {
  const recovery = await import('../server/text-recovery.ts');
  const t = await liveTask();
  try {
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', 'Approved card');
    await until(() => boxText(t) === 'Approved card');
    const pane = (await tmux.tmux('display-message', '-p', '-t', `=${t.session}:`, '#{pane_id}:#{pane_pid}')).trim();
    recovery.write(t.id, { text: 'Approved card message', session: t.session, pane, keyAt: terminalInput.lastKeyAt(t.session),
      at: Date.now(), reason: 'Cleanup waits.', attempts: 0, entered: false });
    terminalInput.noteKey(t.session); // the key that stopped the typing
    const now = new Date().toISOString();
    writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify([
      { id: 'first', text: 'Approved card message', kind: 'message', from: 'taskboard', queued: now, state: 'queued', reason: 'Cleanup waits.', tries: 2, retries: 1 },
      { id: 'second', text: 'Second message', kind: 'message', from: 'taskboard', queued: now, state: 'queued', reason: 'Waits behind the first.', tries: 1 },
    ]));
    queue.start(); queue.stop();
    await tick();
    assert.equal(boxText(t), 'Approved card', 'nothing is removed while the box may still change');
    await pause(3200);
    await tick();
    assert.ok(await until(() => submitted(t).length === 2), `submitted: ${JSON.stringify(submitted(t))}`);
    assert.deepEqual(submitted(t), ['Approved card message', 'Second message']);
    assert.equal(boxText(t), '');
    assert.notEqual(recovery.read(t.id)?.confirmed, false, 'only the confirmed record of the last delivery can remain');
    assert.equal(recovery.read(t.id)?.text ?? 'Second message', 'Second message');
    assert.deepEqual(queue.list(t.id).map(q => q.state), ['delivered', 'delivered']);
    await tick();
    assert.equal(submitted(t).length, 2, 'no message is typed twice');
  } finally { await tmux.killSession(t.session); }
});

test('a typed key from a person in the box with the partial text keeps it, and nothing is deleted', { timeout: 60000 }, async () => {
  const recovery = await import('../server/text-recovery.ts');
  const t = await liveTask();
  try {
    await tmux.tmux('send-keys', '-t', `=${t.session}:`, '-l', 'Approved card and my note');
    await until(() => boxText(t) === 'Approved card and my note');
    const pane = (await tmux.tmux('display-message', '-p', '-t', `=${t.session}:`, '#{pane_id}:#{pane_pid}')).trim();
    recovery.write(t.id, { text: 'Approved card message', session: t.session, pane, keyAt: terminalInput.lastKeyAt(t.session),
      at: Date.now(), reason: 'Cleanup waits.', attempts: 0, entered: false });
    terminalInput.noteKey(t.session);
    writeFileSync(join(store.taskDir(t.id), 'message-queue.json'), JSON.stringify([
      { id: 'mixed', text: 'Approved card message', kind: 'message', from: 'taskboard', queued: new Date().toISOString(), state: 'queued', reason: 'Cleanup waits.', tries: 2, retries: 1 },
    ]));
    queue.start(); queue.stop();
    await tick(); await pause(3200); await tick();
    const q = queue.list(t.id)[0];
    assert.ok(await until(async () => { await tick(); return queue.list(t.id)[0].state === 'delivered'; }, 20000), JSON.stringify(q));
    assert.ok(await until(() => boxText(t) === 'Approved card and my note'), 'the text of the person stays in the box');
    assert.deepEqual(submitted(t), ['Approved card message'], 'the message arrives once, without the text of the person');
    assert.equal(recovery.read(t.id), undefined, 'the record ends, so later messages do not wait for it');
  } finally { await tmux.killSession(t.session); }
});
