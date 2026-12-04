import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTemplateManager } from '../web/src/managerBoard.ts';

const root = mkdtempSync(join(tmpdir(), 'tb-manager-guide-'));
process.env.TASKBOARD_DIR = join(root, 'private');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-manager-guide-${process.pid}`);
process.env.HOME = join(root, 'home');
mkdirSync(join(root, 'home', '.codex'), { recursive: true });
mkdirSync(join(root, 'bin'));
writeFileSync(join(root, 'bin', 'codex'), '#!/bin/sh\nexit 1\n');
chmodSync(join(root, 'bin', 'codex'), 0o755);
process.env.PATH = `${join(root, 'bin')}:${process.env.PATH}`;

const store = await import('../server/store.ts');
const groups = await import('../server/groups.ts');
const role = await import('../server/manager-role.ts');
const guide = await import('../server/manager-guide.ts');
const events = await import('../server/manager-events.ts');
const messages = await import('../server/message-queue.ts');
const agents = await import('../server/agents.ts');

const task = (id: string, num: number) => store.create({ id, num, title: id, agent: 'codex', status: 'idle', cwd: root,
  folder: root, session: `no-session-${num}`, desc: '' });
const boss = task('boss', 1), next = task('next', 2), worker = task('worker', 3);
const group = groups.create('Guide', [boss.id, next.id, worker.id]);
events.start();
const briefings = (id: string) => messages.list(id).filter(m => m.text.includes('manager-guide.md'));
// the server sends a briefing in the background
const count = async (id: string, n: number) => {
  for (let i = 0; i < 100 && briefings(id).length < n; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(briefings(id).length, n);
};

test('a running task that becomes the manager gets its guide and one briefing', async () => {
  assert.doesNotMatch(agents.taskInstructions(store.get(boss.id)!), /manager-guide\.md/);
  role.set(groups.get(group.id)!, boss, 'user', undefined, 'direct');
  await count(boss.id, 1);
  assert.match(briefings(boss.id)[0]!.text, /You now manage group Guide\. Your preset is Direct the group\./);
  const text = readFileSync(guide.guideFile(boss.id), 'utf8');
  for (const part of ['Works, Broken, Blocked, Decisions needed', 'A decision is text that the user sent', 'Now and Later', 'done checks', 'ready to paste']) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /Start up to/);
  assert.match(agents.taskInstructions(store.get(boss.id)!), /manager-guide\.md before you direct work/);
});

test('a preset change updates the guide, and an unrelated group change sends nothing', async () => {
  groups.update(group.id, { color: '#ffffff' });
  await count(boss.id, 1);
  role.set(groups.get(group.id)!, boss, 'user', undefined, 'create');
  await count(boss.id, 2);
  assert.match(briefings(boss.id)[1]!.text, /Your preset in group Guide is now Direct and create tasks\./);
  assert.match(readFileSync(guide.guideFile(boss.id), 'utf8'), /Start up to 8 new tasks a day/);
});

test('a replaced manager loses its guide', async () => {
  role.set(groups.get(group.id)!, next, 'user');
  assert.equal(existsSync(guide.guideFile(boss.id)), false);
  await count(next.id, 1);
});

test('the digest names a worker that stopped without a next step', async () => {
  await events.flush(group.id);
  for (const m of messages.list(next.id)) messages.remove(next.id, m.id);
  store.update(worker.id, { status: 'working' });
  store.update(worker.id, { status: 'idle' });
  await events.flush(group.id);
  const digest = messages.list(next.id).find(m => m.text.startsWith('[Taskboard event digest'))!;
  assert.match(digest.text, /No next step:\n(?:- .*\n)*- #3 worker \(idle\): No named wait and no recent work/);
  assert.doesNotMatch(digest.text, /- #2 next.*No named wait/);
  // the user opened the result: nothing stopped, so a new digest has no list
  for (const m of messages.list(next.id)) messages.remove(next.id, m.id);
  store.update(worker.id, { status: 'unread' });
  store.update(worker.id, { status: 'idle' });
  await events.flush(group.id);
  assert.doesNotMatch(messages.list(next.id).map(m => m.text).join('\n'), /No next step/);
});

test('the manager template sets the role only for its own group, and a failure keeps the started task', async () => {
  const calls: unknown[] = [];
  const set = async (g: string, body: unknown) => { calls.push([g, body]); };
  const t = { id: 'new', num: 9 };
  assert.match(await setTemplateManager({ group: 'g', preset: 'create' }, 'g', t, set) || '', /#9 now manages/);
  assert.deepEqual(calls, [['g', { task: 'new', preset: 'create' }]]);
  assert.equal(await setTemplateManager({ group: 'g', preset: 'none' }, 'g', t, set), undefined);
  assert.equal(await setTemplateManager({ group: 'g', preset: 'direct' }, 'other', t, set), undefined);
  assert.equal(await setTemplateManager(null, 'g', t, set), undefined);
  assert.equal(calls.length, 1);
  assert.match(await setTemplateManager({ group: 'g', preset: 'direct' }, 'g', t, async () => { throw new Error('Refused.'); }) || '', /The task started, but .*Refused\./);
});
