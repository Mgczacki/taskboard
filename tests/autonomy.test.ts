// Task 472: an autonomous task keeps working. The rules and the user's policy reach the agent after a start, a change
// and a compaction, one message answers a question that the policy can cover, and nothing here decides a card.
import { TestResources } from './helpers/test-resources.ts';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const resources = new TestResources();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-autonomy-')));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-autonomy-${process.pid}`);
process.env.CODEX_HOME = join(root, 'codex');
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
mkdirSync(process.env.TASKBOARD_DIR, { recursive: true });
writeFileSync(join(process.env.TASKBOARD_DIR, 'machine.json'), JSON.stringify({ controller: { autostart: false }, permissions: { trustWorkspaces: false } }));
const store = await import('../server/store.ts');
const groups = await import('../server/groups.ts');
const events = await import('../server/events.ts');
const agents = await import('../server/agents.ts');
const approvals = await import('../server/approvals.ts');
const autonomy = await import('../server/autonomy.ts');
const managerRole = await import('../server/manager-role.ts');

let num = 700;
function task(agent: 'claude' | 'codex' | 'antigravity', extra: Partial<store.Task> = {}) {
  const n = ++num, transcript = join(root, `${n}.jsonl`);
  writeFileSync(transcript, '');
  return store.create({ id: `auto-${n}`, num: n, title: `Fixture ${n}`, agent, status: 'working', cwd: root, folder: root, session: `task-${n}`, sessionId: `s-${n}`, transcript, desc: '', ...extra });
}
type T = store.Task;
const ASK = 'The review passed. Should I spin off the Frameless arm now?';
const add = (t: T, o: object) => appendFileSync(t.transcript!, JSON.stringify(o) + '\n');
// one hook of each agent: the text that the model gets, or ''
function prompt(t: T): string {
  if (t.agent === 'antigravity') return (events.antigravityEvent(t.id, 'PreInvocation', { conversationId: t.sessionId, invocationNum: 1 }).output as any)?.injectSteps[0].userMessage || '';
  const input = { hook_event_name: 'PostToolUse', session_id: t.sessionId, tool_name: 'Bash' };
  return ((t.agent === 'claude' ? events.claudeEvent(t.id, input) : events.codexHookEvent(t.id, input)).output as any)?.hookSpecificOutput.additionalContext || '';
}
function stop(t: T, msg: string, fullyIdle = true): string {
  if (t.agent === 'antigravity') {
    add(t, { type: 'USER_INPUT', content: 'go' }); add(t, { type: 'PLANNER_RESPONSE', content: msg });
    return (events.antigravityEvent(t.id, 'Stop', { conversationId: t.sessionId, fullyIdle }).output as any)?.reason || '';
  }
  const input = { hook_event_name: 'Stop', session_id: t.sessionId, last_assistant_message: msg };
  return ((t.agent === 'claude' ? events.claudeEvent(t.id, input) : events.codexHookEvent(t.id, input)).output as any)?.reason || '';
}
const COMPACTION = { antigravity: { step_index: 9, type: 'CHECKPOINT' }, codex: { type: 'compacted', payload: {} }, claude: { type: 'system', subtype: 'compact_boundary' } };
const AGENTS = ['claude', 'codex', 'antigravity'] as const;

for (const agent of AGENTS) {
  test(`${agent}: the policy arrives once, again after a compaction, a restart and a change, and an end notice follows`, () => {
    const t = task(agent, { autonomy: 'on', autonomyPolicy: 'Push stage arms without asking.' });
    const first = prompt(t);
    assert.match(first, /autonomous work is on/);
    assert.match(first, /Push stage arms without asking\./);
    for (const step of autonomy.NEEDS_USER) assert.ok(first.includes(step), step);
    assert.equal(prompt(t), '', 'not repeated');
    add(t, COMPACTION[agent]);
    const again = prompt(t);
    assert.match(again, /Push stage arms without asking\./);
    assert.equal(/instructions\.md/.test(again), agent === 'antigravity');
    assert.equal(prompt(t), '');
    autonomy.started(t.id);
    assert.match(prompt(t), /Push stage arms/);
    store.update(t.id, { autonomyPolicy: 'Run test set B.' });
    assert.match(prompt(t), /Run test set B\./);
    store.update(t.id, { autonomy: 'off' });
    assert.equal(prompt(t), autonomy.OFF_TEXT);
    assert.equal(prompt(t), '');
  });

  test(`${agent}: a question gets one continue message, the next question stays for the user`, () => {
    const t = task(agent, { autonomy: 'on' });
    const text = stop(t, ASK);
    assert.match(text, /continue under your standing policy/);
    assert.match(text, /The user did not write it\. It answers no question and approves nothing\./);
    assert.equal(stop(t, ASK), '', 'one message only');
    stop(t, 'Done. The arm runs.');
    assert.match(stop(t, 'If you want me to kick off the v9.17 scope, say the word.'), /continue under/);
  });
}

test('an Antigravity task without autonomy also gets its instructions back after a compaction', () => {
  const t = task('antigravity');
  assert.equal(prompt(t), '');
  add(t, { type: 'PLANNER_RESPONSE', content: 'the text "type":"CHECKPOINT" in a reply' });
  assert.equal(prompt(t), '');
  add(t, COMPACTION.antigravity);
  assert.match(prompt(t), /this conversation was compacted/);
  const file = join(store.taskDir(t.id), 'instructions.md');
  assert.ok(existsSync(file));
  assert.match(readFileSync(file, 'utf8'), new RegExp(`You are running as task #${t.num}`));
  assert.equal(prompt(t), '');
  // other agents keep their launch instructions
  for (const agent of ['claude', 'codex'] as const) { const x = task(agent); add(x, COMPACTION[agent]); assert.equal(prompt(x), ''); }
});

test('a hook answer that did not arrive is given again', () => {
  const t = task('antigravity', { autonomy: 'on' });
  add(t, COMPACTION.antigravity);
  assert.match(prompt(t), /autonomous work is on/);
  autonomy.hookAnswered(t.id, false);
  assert.match(prompt(t), /instructions\.md[\s\S]*autonomous work is on/);
  autonomy.hookAnswered(t.id, true);
  assert.equal(prompt(t), '');
});

test('an Antigravity task with a background command, and a question after a long reply', () => {
  const long = `${'The audit covers all builds. '.repeat(40)}\n\n${ASK}`;
  assert.match(stop(task('antigravity', { autonomy: 'on' }), long, false), /continue under/);
  // without autonomy the question is no longer cut off, so the dashboard shows that the task asks
  const t = task('antigravity');
  assert.equal(stop(t, long), '');
  assert.equal(store.get(t.id)!.status, 'needs-you');
  assert.match(store.get(t.id)!.ask!, /Should I spin off the Frameless arm now\?/);
});

test('steps that always need the user get no continue message', () => {
  for (const q of ['Should I deploy v9.15 to production?', 'Want me to deploy it to prod now?', 'Should I merge this into main?', 'Shall I push to master?',
    'The trial costs $40. Should I start it?', 'Do you approve the spending?', 'Should I release Taskboard now?', 'Shall I restart the server?',
    'The table is old. Should I delete it?', 'Can you give me the token?']) {
    const t = task('claude', { autonomy: 'on' });
    assert.equal(stop(t, `Work is done. ${q}`), '', q);
    assert.equal(store.get(t.id)!.status, 'needs-you', q);
  }
  assert.ok(!autonomy.needsUser(autonomy.askIn('Do you want me to deploy #369 to Stage?')));
  assert.ok(autonomy.askIn('**Do you authorize submitting the push request for `3ab19c`?**\n\nNo push request has been submitted.'));
  assert.equal(autonomy.askIn('All 12 tests pass. The branch is ready.'), '');
});

test('no continue message when autonomy is off, or while a card waits, and the card stays open', () => {
  const off = task('claude');
  assert.equal(stop(off, ASK), '');
  assert.equal(store.get(off.id)!.status, 'needs-you');
  const t = task('claude', { autonomy: 'on' });
  let ran = false;
  const card = approvals.request({ actor: t.id, action: 'scope', summary: 'attach a worktree', detail: '', payload: {} }, async () => { ran = true; return 'x'; });
  assert.equal(stop(t, ASK), '');
  prompt(t);
  assert.equal(approvals.get(card.id)!.state, 'pending');
  assert.equal(ran, false);
});

test('the group setting covers its tasks, a task can leave it, and it stays in the group file', () => {
  const t = task('codex'), g = groups.create('Autonomy group', [t.id]);
  assert.equal(autonomy.isOn(t), false);
  groups.update(g.id, { autonomy: { on: true, policy: 'Use test set A.', at: new Date().toISOString() } });
  assert.match(prompt(t), /the group Autonomy group[\s\S]*Use test set A\./);
  groups.load();
  assert.equal(groups.get(g.id)!.autonomy?.policy, 'Use test set A.');
  store.update(t.id, { autonomy: 'off' });
  assert.equal(autonomy.isOn(t), false);
  assert.throws(() => autonomy.checkPolicy('x'.repeat(autonomy.MAX_POLICY + 1)), /characters or fewer/);
});

test('a manager directs its group, but its text is never an approval, and a first prompt names its writer', () => {
  const manager = task('antigravity', { title: 'Manager' }), worker = task('codex', { desc: 'Keep commit local.', promptBy: manager.id, sessionId: undefined });
  const other = task('codex');
  const g = groups.create('Directed', [manager.id, worker.id]);
  assert.equal(managerRole.directs(manager.id, worker.id), undefined);
  groups.update(g.id, { manager: manager.id, managerPreset: 'direct' });
  const line = managerRole.directs(manager.id, worker.id)!;
  assert.match(line, /Do not ask the user to confirm it\. It is not the user's approval of a card, a push, a merge, a deploy, spending or a release\./);
  assert.equal(managerRole.directs(manager.id, other.id), undefined);
  assert.match(agents.firstPrompt(worker), new RegExp(`^\\[First prompt from #${manager.num} "Manager", the manager of group Directed\\..*can change this assignment\\.\\]\\n\\nKeep commit local\\.$`));
  groups.update(g.id, { managerPreset: 'watch' });
  assert.equal(managerRole.directs(manager.id, worker.id), undefined);
  assert.match(agents.firstPrompt(worker), /an agent\. It is not the user's approval/);
  assert.equal(agents.firstPrompt(task('codex', { desc: 'Do it.' })), 'Do it.');
  const text = agents.taskInstructions(worker);
  assert.match(text, /Do not ask the user for permission to submit it\./);
});
