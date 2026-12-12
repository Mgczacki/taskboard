// Files that the server puts in a task's Taskboard inbox for its agent: a comment from a mail card that the user sent
// back, a message or file routed to the task, a notice for the controller about a new message. Each one must reach the
// agent. Claude Code and Codex read new inbox files at their next tool call or prompt, and Antigravity at its next model
// call or at the end of a turn (hooks, events.ts). An idle agent gets a notice that Taskboard types into its terminal.
// deliver() types the notice at once with agents.sendTaskText, which resumes a stopped or suspended task first and waits
// for its input prompt. Codex and Claude Code queue text typed during a turn. When the notice cannot be typed, the file
// stays in the inbox's .pending.json, the reason is saved in TB_DIR/inbox-deliveries.json, and Taskboard types the notice
// again when the task's status next changes to idle, unread or review (a turn ended, or the task resumed), and when the
// input box is empty again (message-queue.ts). A working Claude Code also gets the notice at its next tool call: the
// PostToolUse hook returns it as additionalContext (events.ts).
// A file also counts as delivered when a hook or `tb inbox wait` tells the agent about it (docs.onInboxTold).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';
import * as agents from './agents.ts';
import * as docs from './docs.ts';
import * as store from './store.ts';
import * as tmux from './tmux.ts';
import * as recovery from './text-recovery.ts';
import { oneLine } from './deliver-text.ts';

export interface Delivery {
  task: string; name: string; queued: string;
  deliveredAt?: string; resumed?: boolean;
  // why the last try did not type the notice; cleared on delivery
  problem?: string; triedAt?: string;
  tries?: number;
  blocked?: boolean; // set by versions before task 287, which stopped after 5 minutes: tried again when the session runs
}
const FILE = join(TB_DIR, 'inbox-deliveries.json');
const items = new Map<string, Delivery>();
const key = (task: string, name: string) => `${task}/${name}`;
try { for (const d of JSON.parse(readFileSync(FILE, 'utf8')) as Delivery[]) items.set(key(d.task, d.name), d); } catch { /* first start */ }
// keeps the undelivered entries and the last 500 delivered ones
function save() {
  const all = [...items.values()], open = all.filter(d => !d.deliveredAt), done = all.filter(d => d.deliveredAt).slice(-500);
  for (const d of all) if (d.deliveredAt && !done.includes(d)) items.delete(key(d.task, d.name));
  try { writeFileSync(FILE, JSON.stringify([...open, ...done], null, 2)); } catch { /* disk full: the entries stay in memory */ }
}
const now = () => new Date().toISOString();

export const get = (task: string, name: string) => items.get(key(task, name));

// Records a file that the agent must be told about, without trying to type the notice.
export function track(task: string, name: string, problem?: string): Delivery {
  let d = items.get(key(task, name));
  if (!d) { d = { task, name, queued: now(), ...(problem ? { problem } : {}) }; items.set(key(task, name), d); save(); }
  return d;
}

docs.onInboxTold((task, names) => {
  const entry = recovery.read(task);
  if (entry && !entry.confirmed && /^New files? in your Taskboard inbox\./.test(entry.text))
    recovery.write(task, { ...entry, cleanupOnly: true });
  let changed = false;
  for (const name of names) {
    const d = items.get(key(task, name));
    if (d && !d.deliveredAt) { d.deliveredAt = now(); delete d.problem; changed = true; }
  }
  if (changed) save();
});

// One try at a time for each task: a second try waits for the first and then finds nothing left to send.
const chains = new Map<string, Promise<void>>();
function attempt(taskId: string, box?: string): Promise<void> {
  const next = (chains.get(taskId) || Promise.resolve()).then(() => tryOnce(taskId, box));
  chains.set(taskId, next);
  return next.finally(() => { if (chains.get(taskId) === next) chains.delete(taskId); });
}
// The pause after a failed try. It ends early when the input box is in another state than at that try.
const pauses = new Map<string, { until: number; box: string }>();
async function tryOnce(taskId: string, box = '') {
  const waiting = [...items.values()].filter(d => d.task === taskId && !d.deliveredAt);
  if (!waiting.length) return;
  const pending = docs.pendingInboxNotice(taskId);
  const names = new Set(pending?.names || []);
  // a hook or `tb inbox wait` already told the agent about these
  for (const d of waiting) if (!names.has(d.name)) { d.deliveredAt = now(); delete d.problem; }
  const open = waiting.filter(d => !d.deliveredAt);
  const fail = (problem: string) => { for (const d of open) { d.problem = problem; d.triedAt = now(); } save(); };
  if (!open.length || !pending) return save();
  const t = store.get(taskId);
  if (!t) return fail('The task no longer exists.');
  if (t.agent === 'antigravity' && t.status === 'working') return fail('The agent is working. Antigravity reads new inbox files at its next model call or when its turn ends.');
  // Each failed try makes the pause before the next one longer. A file that arrives in the pause has had no try yet.
  const tries = Math.min(...open.map(d => d.tries || 0));
  const paused = pauses.get(taskId);
  if (tries && paused && Date.now() < paused.until && (!box || paused.box === box)) return;
  // A notice from before task 287 stopped for good. It does not start an agent that does not run.
  if (open.some(d => d.blocked)) {
    const s = (await tmux.listSessions())?.find(x => x.name === t.session);
    if (!s || s.dead) return;
    for (const d of open) { delete d.blocked; d.tries = 0; }
  }
  pauses.set(taskId, { until: Date.now() + Math.min(5 * 60_000, 4000 * 2 ** tries), box });
  try {
    for (const d of open) d.tries = (d.tries || 0) + 1;
    save();
    if (t.role === 'controller') {
      // sendTaskText resumes a stopped task; the controller is started only by agents.startController
      const s = (await tmux.listSessions())?.find(x => x.name === t.session);
      if (!s || s.dead) throw new Error('The controller is not running. Taskboard tells it when it starts again.');
    }
    const result = await agents.sendTaskText(t, pending.notice);
    for (const d of open) d.resumed = result.resumed;
    docs.acknowledgeInboxNotice(taskId, pending.names);
    store.update(taskId, { status: 'working', ask: '', statusSource: `Inbox notice sent to the agent${result.resumed ? ' after resuming the task' : ''} at ${new Date().toLocaleTimeString()}.` });
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
}

// Tells the agent about a file that is already in its inbox and in .pending.json. Resolves after the try, with the result.
export async function deliver(task: string, name: string): Promise<Delivery> {
  const d = track(task, name);
  await attempt(task);
  return d;
}

// Tasks with files that the agent was not told about, and those files (message-queue.ts tries them again every 2 s
// when the input box is empty, and the dashboard shows them on the task).
export const openTasks = () => [...new Set([...items.values()].filter(d => !d.deliveredAt).map(d => d.task))];
export const openFor = (task: string) => [...items.values()].filter(d => d.task === task && !d.deliveredAt);
export const retry = (task: string, box?: string) => attempt(task, box);

export function recovered(task: string, text: string) {
  const pending = docs.pendingInboxNotice(task);
  if (pending && oneLine(pending.notice) === text) docs.acknowledgeInboxNotice(task, pending.names);
}

// Tries again when a task's turn ends or the task resumes, and at server start for tasks that wait for input.
const retryStatuses = new Set(['idle', 'unread', 'review']);
const lastStatus = new Map<string, string>();
export function start() {
  store.onTaskRemoved(id => lastStatus.delete(id));
  store.onTaskChange(t => {
    const before = lastStatus.get(t.id); lastStatus.set(t.id, t.status);
    if (before === t.status || !retryStatuses.has(t.status)) return;
    if ([...items.values()].some(d => d.task === t.id && !d.deliveredAt)) void attempt(t.id);
  });
  const tasks = new Set([...items.values()].filter(d => !d.deliveredAt).map(d => d.task));
  for (const id of tasks) {
    const t = store.get(id); if (!t) continue;
    lastStatus.set(id, t.status);
    if (retryStatuses.has(t.status)) void attempt(id);
  }
}
