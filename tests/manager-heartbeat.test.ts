import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { TestResources } from './helpers/test-resources.ts';
import { waitFor } from './helpers/wait-for.ts';

const root = mkdtempSync(join(tmpdir(), 'tb-manager-heartbeat-'));
process.env.HOME = root;
process.env.TASKBOARD_DIR = join(root, 'private');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_TMUX_SOCKET = new TestResources().socket(`tb-manager-heartbeat-${process.pid}`);

const store = await import('../server/store.ts');
const groups = await import('../server/groups.ts');
const events = await import('../server/manager-events.ts');
const messages = await import('../server/message-queue.ts');

const task = (id: string, num: number) => store.create({ id, num, title: id, agent: 'codex', status: 'idle',
  cwd: root, folder: root, session: `no-session-${num}`, desc: '', role: id === 'controller' ? 'controller' : undefined });
const controller = task('controller', 0), manager = task('manager', 1), worker = task('worker', 2);
const group = groups.create('Heartbeat', [manager.id, worker.id]);
groups.update(group.id, { manager: manager.id });

const minute = 60_000;
// Advance the heartbeat clock and call flush() directly for each batch of events.
mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
after(() => { mock.timers.reset(); rmSync(root, { recursive: true, force: true }); });
events.start();

test('an archived manager keeps its digest without a heartbeat notice', async () => {
  store.update(manager.id, { status: 'archived' });
  mock.timers.tick(31 * minute);
  for (const text of ['Waiting for review.', 'Review finished.']) {
    events.record(worker.id, 'waiting', text);
    assert.deepEqual(events.heartbeat(group.id), {
      pending: 1, lastEvent: new Date().toISOString(), lastTurn: manager.updated, notResponding: false,
    });
    mock.timers.tick(minute);
    assert.equal(controller.communicationAt, undefined);
    await events.flush(group.id);
    assert.equal(events.heartbeat(group.id).pending, 0);
    mock.timers.tick(minute);
  }
  assert.equal(messages.list(controller.id).length, 0);
  assert.equal(messages.list(manager.id).filter(m => m.state === 'queued').length, 1);
  store.update(manager.id, { status: 'idle' });
  const digest = messages.takeForHook(manager.id, 'Stop') || '';
  assert.match(digest, /Waiting for review\./);
  assert.match(digest, /Review finished\./);
});

test('the controller gets one notice when a live manager has pending events after 30 minutes', async () => {
  store.update(manager.id, { status: 'idle' });
  mock.timers.tick(30 * minute);
  events.record(worker.id, 'waiting', 'Waiting for a decision.');
  assert.equal(events.heartbeat(group.id).notResponding, false);
  mock.timers.tick(minute);
  assert.equal(events.heartbeat(group.id).notResponding, true);
  await waitFor(() => messages.list(controller.id).length, { description: 'a heartbeat notice for the live manager', timeoutMs: 5000 });
  mock.timers.tick(minute);
  const notices = messages.list(controller.id);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.text, /Manager #1 of Heartbeat .*has not updated for 30 minutes/);
});
