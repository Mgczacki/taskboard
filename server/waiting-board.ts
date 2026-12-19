import * as store from './store.ts';
import * as approvals from './approvals.ts';
import * as pending from './pending.ts';
import * as review from './review.ts';
import * as links from './links.ts';
import * as messageQueue from './message-queue.ts';
import type { Group } from './groups.ts';
import * as managerCheckins from './manager-checkins.ts';
import * as managerEvents from './manager-events.ts';
import * as groups from './groups.ts';
import * as machines from './machines.ts';
import * as managerReport from './manager-report.ts';

export function waitFor(t: store.Task): store.WaitingOn | undefined {
  const card = approvals.pendingFor(t.id)[0];
  if (card) return { on: 'user', target: card.target || card.id, reason: card.summary, needs: card.summary,
    since: card.created, card: card.id, unblocks: card.unblocks || [], source: 'checked' };
  const question = pending.list().find(x => x.taskId === t.id);
  if (question) return { on: 'user', target: question.id, reason: question.question, needs: question.question,
    since: question.createdAt, card: question.id, unblocks: [], source: 'checked' };
  const r = review.pendingFor(t.id);
  if (r) return { on: 'user', target: r.path, reason: 'Review requested', needs: `Review ${r.path}`,
    since: r.requestedAt, card: '', unblocks: [], source: 'checked' };
  const dep = t.links?.find(l => l.kind === 'dependsOn' && !links.depDone(l));
  if (dep) return { on: 'task', target: String(store.get(dep.to)?.num || dep.to), reason: dep.note || 'Dependency not met',
    needs: `Complete task #${store.get(dep.to)?.num || dep.to}`, since: dep.at, card: '', unblocks: [], source: 'checked' };
  const delivery = messageQueue.deliveryWait(t.id);
  if (delivery) return { on: 'task', target: String(t.num), reason: delivery.reason, needs: `Retry or review delivery: ${delivery.reason}`,
    since: delivery.since, card: '', unblocks: [], source: 'checked' };
  const ready = links.state(t) === 'ready';
  if (t.waitingOn?.on && t.waitingOn.on !== 'nothing' && !(ready && t.waitingOn.on === 'task' &&
      (t.links || []).some(link => link.kind === 'dependsOn' && links.depDone(link) &&
        [link.to, String(store.get(link.to)?.num), `#${store.get(link.to)?.num}`].includes(t.waitingOn!.target)))) return t.waitingOn;
  if (t.status === 'needs-you' && t.ask) return { on: 'user', target: '', reason: t.ask, needs: t.ask,
    since: t.statusAt, card: '', unblocks: [], source: 'reported' };
  const lines = store.readLog(t.id).split('\n').reverse();
  const line = lines.find(x => x.startsWith('- Waiting:'))?.slice('- Waiting:'.length).trim();
  if (line && !ready && !/^nothing\.?$/i.test(line)) return { on: 'nothing', target: '', reason: line, needs: '',
    since: t.updated, card: '', unblocks: [], source: 'log' };
}

// A task of another machine in a group of this one. Its cards and reported waits stay on its machine, so the status decides the column.
function remoteRow(stored: string) {
  const { task: t, ref } = machines.member(stored);
  if (!t || t.status === 'archived') return;
  const column: 'needsYou' | 'blocked' | 'running' | 'free' = ['needs-you', 'review'].includes(t.status) ? 'needsYou' : t.status === 'stopped' ? 'blocked' : t.status === 'working' ? 'running' : 'free';
  const waitingOn = column === 'needsYou' ? { on: 'user', target: '', reason: t.ask || 'Needs you', needs: t.ask || 'Needs you', since: t.statusAt, card: '', unblocks: [], source: 'reported' } : undefined;
  return { id: t.id, num: t.num, ref, machine: t.machine, column, title: t.title, status: t.status, now: t.now, waitingOn,
    ageMinutes: Math.max(0, Math.round((Date.now() - Date.parse(t.statusAt)) / 60000)), source: machines.stateOf(t.machine.id)?.online ? 'reported' : 'old' };
}

export function board(g: Group) {
  const columns: Record<'needsYou' | 'waitingOther' | 'running' | 'free' | 'blocked', unknown[]> =
    { needsYou: [], waitingOther: [], running: [], free: [], blocked: [] };
  for (const id of g.tasks) {
    const t = store.get(id); if (!t) { const row = remoteRow(id); if (row) columns[row.column].push(row); continue; }
    if (t.status === 'archived') continue;
    const waitingOn = waitFor(t);
    const old = t.status !== 'working' && Date.now() - Date.parse(waitingOn?.since || t.updated) > 2 * 60 * 60_000;
    const row = { id: t.id, num: t.num, ref: `#${t.num}`, title: t.title, status: t.status, state: links.state(t), now: t.now,
      violation: managerCheckins.violation(t, waitingOn), waitingOn, ageMinutes: Math.max(0, Math.round((Date.now() - Date.parse(waitingOn?.since || t.statusAt)) / 60000)),
      source: old ? 'old' : waitingOn?.source || 'reported' };
    if (waitingOn?.on === 'user') columns.needsYou.push(row);
    else if (t.status === 'stopped' || waitingOn?.needs.startsWith('Retry or')) columns.blocked.push(row);
    else if (waitingOn && waitingOn.on !== 'nothing') columns.waitingOther.push(row);
    else if (t.status === 'working') columns.running.push(row);
    else columns.free.push(row);
  }
  return { group: { id: g.id, name: g.name, manager: g.manager }, heartbeat: managerEvents.heartbeat(g.id), report: managerReport.get(g.id), columns };
}

export function allBoards() {
  const all = groups.all();
  const grouped = new Set(all.flatMap(g => g.tasks));
  const ungrouped = store.all().filter(t => !grouped.has(t.id) && t.role !== 'controller' && t.status !== 'archived');
  return [...all.map(board), ...(ungrouped.length ? [board({ id: '__ungrouped__', name: 'Ungrouped', color: '',
    tasks: ungrouped.map(t => t.id), created: '' })] : [])];
}
