// The "Status to chat" button on the Canvas (task 250): Taskboard collects the current status, builds the text
// (status-summary.ts) and gives it to the controller with the same message queue as a dashboard message
// (message-queue.ts send): typed at once when the input box is empty, else queued. A draft in the box is kept
// (deliver-text.ts). A text longer than INLINE_MAX goes to a file in the controller's task folder, and the box gets the path.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as store from './store.ts';
import * as groups from './groups.ts';
import * as accounts from './accounts.ts';
import * as approvals from './approvals.ts';
import * as pending from './pending.ts';
import * as review from './review.ts';
import * as waitingBoard from './waiting-board.ts';
import * as messageQueue from './message-queue.ts';
import { buildStatus, messageFor, type Column, type StatusGroup, type StatusInput, type StatusNeed, type StatusTask } from './status-summary.ts';

const LIVE_OUT = ['archived', 'parked', 'suspended'];

type BoardRow = { id: string; num: number; ref?: string; title: string; status: string; ageMinutes: number; waitingOn?: store.WaitingOn };
function groupOf(board: ReturnType<typeof waitingBoard.board>): StatusGroup {
  const tasks: StatusTask[] = [];
  for (const [column, rows] of Object.entries(board.columns) as [Column, BoardRow[]][]) for (const r of rows) {
    const t = store.get(r.id);
    const w = r.waitingOn;
    tasks.push({ num: r.num, ref: r.ref, title: r.title, agent: t?.agent || 'unknown', account: t?.account, status: r.status, column,
      wait: w ? `${w.on}${w.target ? ` ${w.target}` : ''}: ${w.needs || w.reason}` : undefined, minutes: r.ageMinutes });
  }
  const manager = board.group.manager ? store.get(board.group.manager)?.num : undefined;
  return { name: board.group.name, manager, tasks };
}

export function collect(now = new Date()): StatusInput {
  const c = store.get('controller');
  const needs: StatusNeed[] = [
    ...approvals.open().map(x => ({ kind: 'card' as const, id: x.id, taskNum: store.get(x.actor)?.num, text: x.summary })),
    ...pending.list().filter(x => x.state === 'pending').map(x => ({ kind: 'question' as const, id: x.id, taskNum: x.taskNum, text: x.question })),
    ...store.all().filter(t => t.status !== 'archived').flatMap(t => { const r = review.pendingFor(t.id); return r ? [{ kind: 'review' as const, id: r.id, taskNum: t.num, text: `Review ${r.path}` }] : []; }),
  ];
  const all = store.all();
  return {
    at: now,
    controller: c && c.status !== 'archived' ? { status: c.status, agent: c.agent } : undefined,
    groups: waitingBoard.allBoards().map(groupOf),
    needs,
    accounts: accounts.all().map(a => ({
      id: a.id, name: a.name, agent: a.agent, maxParallel: a.maxParallel,
      running: all.filter(t => (t.account || accounts.defaultFor(t.agent)?.id) === a.id && !LIVE_OUT.includes(t.status)).length,
      limited: a.limited?.note,
      usage: a.usage && !accounts.usageStale(a) ? a.usage.windows.map(w => `${w.label} ${w.usedPct}%`).join(', ') || undefined : undefined,
    })),
  };
}

export interface StatusResult extends messageQueue.SendResult { chars: number; file?: string }

// Throws when there is no controller to send to. Otherwise the result of messageQueue.send, with the length of the
// whole status and the file path when the status went to a file.
export async function sendStatus(now = new Date()): Promise<StatusResult> {
  const c = store.get('controller');
  if (!c || c.status === 'archived') throw new Error('The controller is not running. Start it, then press Status to chat again.');
  const input = collect(now);
  const full = buildStatus(input);
  const msg = messageFor(input, full, () => {
    const dir = join(store.taskDir('controller'), 'status');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${now.toISOString().replace(/[:.]/g, '-')}.md`);
    writeFileSync(path, full + '\n');
    return path;
  });
  const r = await messageQueue.send(c, msg.text, { from: 'you', kind: 'message' });
  return { ...r, chars: full.length, ...(msg.file ? { file: msg.file } : {}) };
}
