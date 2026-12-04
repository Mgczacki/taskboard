import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const root = mkdtempSync(join(tmpdir(), 'tb-manager-report-'));
process.env.TASKBOARD_DIR = join(root, 'private');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-manager-report-${process.pid}`);
process.env.HOME = join(root, 'home');
mkdirSync(process.env.HOME, { recursive: true });

const store = await import('../server/store.ts');
const groups = await import('../server/groups.ts');
const checkins = await import('../server/manager-checkins.ts');
const reports = await import('../server/manager-report.ts');
const messages = await import('../server/message-queue.ts');
const { board } = await import('../server/waiting-board.ts');

const task = (id: string, num: number, status: 'idle' | 'parked' | 'review') => store.create({ id, num, title: id, agent: 'codex', status,
  cwd: root, folder: root, session: `no-session-${num}`, desc: '' });
// a parked manager keeps its messages in the queue, so no agent starts
const boss = task('boss', 1, 'parked'), worker = task('worker', 2, 'review');
const group = groups.create('Reports', [boss.id, worker.id]);
groups.update(group.id, { manager: boss.id });

test('only the group manager reports, and the board holds the last report', () => {
  assert.throws(() => reports.save(worker.id, group.id, { works: 'x' }), /Only the manager/);
  assert.throws(() => reports.save('', group.id, { works: 'x' }), /Only the manager/);
  assert.throws(() => reports.save(boss.id, group.id, { works: '  ' }), /at least one/);
  assert.throws(() => reports.save(boss.id, group.id, { works: 'x'.repeat(2001) }), /2000/);
  assert.equal(board(group).report, undefined);
  reports.save(boss.id, group.id, { works: 'Old' });
  reports.save(boss.id, group.id, { works: 'Login on build 12', decisions: '1. Ship it? Yes.' });
  assert.equal(board(group).report?.works, 'Login on build 12');
  assert.equal(board(group).report?.broken, '');
});

test('a document that waits 24 hours for review gives one check-in a day', async () => {
  const start = Date.now(), since = new Date(start).toISOString();
  writeFileSync(join(process.env.TASKBOARD_DIR!, 'reviews.json'), JSON.stringify({ r: { id: 'r', path: '/plan.md', name: 'plan.md', task: worker.id,
    state: 'pending', version: 1, versions: [], comments: [], requestedAt: since, updated: since } }));
  const list = () => messages.list(boss.id).filter(m => m.text.startsWith('[Taskboard check-in'));
  await checkins.checkIns(start + checkins.REVIEW_MS - 1);
  assert.equal(list().length, 0);
  await checkins.checkIns(start + checkins.REVIEW_MS);
  assert.equal(list().length, 1);
  assert.match(list()[0]!.text, /waited more than 24 hours for the user.*Do not treat the silence as approval/);
  assert.doesNotMatch(list()[0]!.text, /Ask for status/);
  // the manager read the notice: the next one comes a day later, not after 30 minutes
  messages.remove(boss.id, list()[0]!.id);
  await checkins.checkIns(start + checkins.REVIEW_MS + checkins.SILENCE_MS * 2);
  assert.equal(list().length, 0);
  await checkins.checkIns(start + checkins.REVIEW_MS * 2);
  assert.equal(list().length, 1);
});

test('the dashboard shows each part as plain text', async () => {
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const globals = globalThis as Record<string, unknown>;
  Object.assign(globals, { localStorage: storage, sessionStorage: storage, addEventListener: () => {}, removeEventListener: () => {},
    location: new URL('http://127.0.0.1/'), WebSocket: class { close() {} send() {} } });
  globals.window = globals;
  const { ReportView } = await import('../web/src/components/ManagerBoard.tsx');
  const html = renderToStaticMarkup(createElement(ReportView, { who: '#1', report: { at: new Date().toISOString(), task: 'boss', works: '<b>Login</b>', broken: '', blocked: '', decisions: '1. Ship?' } }));
  assert.match(html, /Works<\/b><div>&lt;b&gt;Login/);
  assert.match(html, /Broken<\/b><div>None/);
  assert.match(html, /Decisions needed<\/b><div>1\. Ship\?/);
  assert.match(renderToStaticMarkup(createElement(ReportView, { who: '' })), /not sent a report yet/);
});
