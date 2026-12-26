// The cards of paired machines: approval cards, permits, questions of the Waiting page, message drafts and document
// reviews. Paired machines trust each other: an answer from the dashboard of one machine counts as a click on the
// dashboard of the other one.
// - Reading: this server asks each online machine for its cards every 2 s (POST /api/peer/cards) and shows them with ids
//   like "studio~30448ee6", as it does for tasks. The other machine sends the lists again only when they changed.
// - Answering: a dashboard request for such an id goes signed to POST /api/peer/card-action there (forward). That server
//   checks the signature and then handles it as a request of its own dashboard (receive), so the rules of each card kind
//   exist once. A task, tb or the controller cannot answer: only a dashboard request is forwarded.
// - `seen` is the version of the card that the page showed. The other machine refuses an answer to a card that changed.
import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Approval } from './approvals.ts';
import { human } from './a2anotes/auth.ts';
import { agentCard } from './a2anotes/card-view.ts';
import { URL_BASE } from './config.ts';
import { versionOf } from './controller-approve.ts';
import type { Dismissal } from './dismiss.ts';
import * as machines from './machines.ts';
import * as peer from './peer.ts';
import type { PendingItem } from './pending.ts';
import * as transfer from './transfer.ts';

export const LIST = '/api/peer/cards', ACTION = '/api/peer/card-action';
// A permit or a merge can run for minutes before its route answers.
const ACTION_MS = 280_000;
export interface Cards { approvals: Approval[]; items: PendingItem[]; answered: PendingItem[]; dismissed: Dismissal[] }
const NONE: Cards = { approvals: [], items: [], answered: [], dismissed: [] };
type Machine = machines.Machine;

const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16);
export const cardVersion = (a: Approval) => hash([versionOf(a), a.version, a.staleFacts, a.reopened?.at]);
export const itemVersion = (i: PendingItem) => hash([i.question, i.kind, i.options.map(o => [o.key, o.label, o.send]), i.questions, i.details, i.screen?.hash]);

// ---------- the ids of another machine, as this server shows them ----------
const at = (m: Machine, id: string) => m.id + machines.SEP + id;
const maybe = (m: Machine, id: unknown) => typeof id === 'string' && id ? at(m, id) : id;
const num = (m: Machine, n: unknown) => n === undefined ? undefined : `${machines.tagOf(m).address}#${n}`;
export function viewCard(m: Machine, a: any): any {
  const p = a.payload;
  return { ...a, id: at(m, a.id), actor: at(m, a.actor), machine: machines.tagOf(m),
    ...(a.allow ? { allow: { ...a.allow, from: maybe(m, a.allow.from), to: maybe(m, a.allow.to), fromNum: num(m, a.allow.fromNum), toNum: num(m, a.allow.toNum) } } : {}),
    ...(p && typeof p === 'object' && !Array.isArray(p) ? { payload: { ...p, ...Object.fromEntries(['permitId', 'pushId', 'message'].filter(k => typeof p[k] === 'string').map(k => [k, at(m, p[k])])),
      ...(p.writer?.id ? { writer: { ...p.writer, id: at(m, p.writer.id), num: num(m, p.writer.num) } } : {}) } } : {}) };
}
export const viewItem = (m: Machine, i: any): any => ({ ...i, id: at(m, i.id), taskId: at(m, i.taskId), taskNum: num(m, i.taskNum), machine: machines.tagOf(m), sig: maybe(m, i.sig),
  sameIn: i.sameIn?.map((s: any) => ({ id: at(m, s.id), taskId: at(m, s.taskId), taskNum: num(m, s.taskNum) })),
  ...(i.answer?.tasks ? { answer: { ...i.answer, tasks: i.answer.tasks.map((n: number) => num(m, n)) } } : {}) });
const viewDismissal = (m: Machine, d: any): any => ({ ...d, sig: at(m, d.sig), taskId: at(m, d.taskId), taskNum: num(m, d.taskNum), machine: machines.tagOf(m) });
// a permit, a push record or a document review
const viewRecord = (m: Machine, x: any): any => ({ ...x, id: at(m, x.id), machine: machines.tagOf(m), ...(x.taskId ? { taskId: at(m, x.taskId) } : {}), ...(x.task ? { task: at(m, x.task) } : {}),
  ...(x.taskNum !== undefined ? { taskNum: num(m, x.taskNum) } : {}), ...(x.approvalId ? { approvalId: at(m, x.approvalId) } : {}) });
// The answer of the other machine to an action, with ids of this server
function viewAnswer(m: Machine, path: string, x: any): any {
  if (Array.isArray(x)) return x.map(y => viewAnswer(m, path, y));
  if (!x || typeof x !== 'object' || x.error) return x;
  if (path.startsWith('/api/approvals/')) return x.approval ? { ...x, approval: viewCard(m, x.approval) } : x.action ? viewCard(m, x) : x;
  if (/^\/api\/pending\/[^/]+\/reply/.test(path)) return x;
  if (path.startsWith('/api/pending/')) return x.taskId ? viewItem(m, x) : x;
  if (path === '/api/dismiss') return x.sig ? viewDismissal(m, x) : x;
  if (path.startsWith('/api/refusals/')) return x.permit ? { ...x, permit: viewRecord(m, x.permit) } : x;
  return /^\/api\/(permits|git\/pushes|review)/.test(path) && x.id && (x.taskId || x.task) ? viewRecord(m, x) : x;
}

// ---------- the cards of the other machines ----------
const got = new Map<string, { rev: string; cards: Cards }>();
const busy = new Set<string>();
let changed = () => {};
async function read(m: Machine) {
  if (busy.has(m.id) || !machines.stateOf(m.id)?.online) return;
  busy.add(m.id);
  try {
    const r = await peer.call<{ rev: string; cards?: Cards }>(m, LIST, { rev: got.get(m.id)?.rev || '' }, 8000);
    if (r?.cards && machines.get(m.id) === m) { got.set(m.id, { rev: r.rev, cards: r.cards }); changed(); }
  } catch { /* offline, or an older Taskboard: the last known cards stay */ }
  finally { busy.delete(m.id); }
}
export function start(onChange: () => void) {
  changed = onChange;
  setInterval(() => {
    for (const id of got.keys()) if (!machines.get(id)) { got.delete(id); changed(); }
    machines.all().forEach(m => void read(m));
  }, 2000).unref();
}
const each = <T>(pick: (m: Machine, c: Cards) => T[]) => machines.all().flatMap(m => pick(m, got.get(m.id)?.cards || NONE));
export const approvals = (): (Approval & { machine: ReturnType<typeof machines.tagOf>; seen: string })[] => each((m, c) => c.approvals.map(a => viewCard(m, a)));
export const items = (): PendingItem[] => each((m, c) => c.items.map(i => viewItem(m, i)));
export const answered = (): PendingItem[] => each((m, c) => c.answered.map(i => viewItem(m, i)));
export const dismissed = (): Dismissal[] => each((m, c) => c.dismissed.map(d => viewDismissal(m, d)));

// What `tb approvals list` shows of the open cards of other machines. The controller reads them and never decides them.
export const controllerCards = () => approvals().filter(a => a.state === 'pending').map(a => {
  const c = agentCard(a), t = machines.stateOf(a.machine.id)?.tasks.find(x => x.id === a.actor);
  const until = Date.parse(a.validUntil || '');
  return { id: a.id, machine: a.machine, kind: null, kindName: null, task: t && t.role !== 'controller' ? { id: t.id, num: t.num, title: t.title } : null, requestedBy: a.actor,
    summary: c.summary, detail: c.detail, created: a.created, version: a.seen, ...(Number.isFinite(until) ? { expiresAt: new Date(until).toISOString() } : {}), controllerMayApprove: false,
    userOnly: `This card is on ${a.machine.name}. The user decides it on a dashboard of either machine.` };
});

async function send(m: Machine, method: string, path: string, body: unknown, seen?: unknown, timeoutMs = ACTION_MS) {
  if (!machines.secure(m)) throw new Error('it needs the machine link, HTTPS or a local address');
  const signed = transfer.signedRequest(ACTION, { method, path, body, seen });
  const r = await machines.call(m, 'POST', ACTION, signed.payload, signed.headers, timeoutMs);
  if (r.status === 404 && typeof r.data === 'string' && r.data.includes(ACTION)) return { ...r, status: 502, type: 'application/json', data: { error: `Update Taskboard on ${m.name} to answer its cards here.` } };
  return { ...r, data: viewAnswer(m, path.split('?')[0], r.data) };
}
// A list that a page reads while it is open (permits, reviews), from every online machine
export async function lists(path: string): Promise<any[]> {
  const all = await Promise.all(machines.all().filter(m => machines.stateOf(m.id)?.online).map(m =>
    send(m, 'GET', path, undefined, undefined, 4000).then(r => r.status === 200 && Array.isArray(r.data) ? r.data : [], () => [])));
  return all.flat();
}

// ---------- a request of this dashboard for a card of another machine ----------
const CARD = /^\/api\/(?:approvals|permits|pending|git\/pushes|refusals|review|a2anotes\/messages)\/([^/]+)(?:\/.*)?$/;
const remote = (id: unknown) => { const s = typeof id === 'string' ? machines.split(id) : null, m = s && machines.get(s.machine); return m ? { m, id: s!.id } : null; };
export async function forward(req: Request, res: Response, next: NextFunction) {
  const part = CARD.exec(req.path)?.[1], dismiss = req.method === 'POST' && ['/api/dismiss', '/api/dismiss/bring-back'].includes(req.path);
  let id: string | undefined;
  try { id = part && decodeURIComponent(part); } catch { return next(); }
  const target = remote(dismiss ? req.body?.item || req.body?.task || req.body?.sig : id);
  if (!target) return next();
  const { m } = target;
  if (!human(req)) return res.status(403).json({ error: `This card is on ${m.name}. Only the user answers it, on a dashboard.` });
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const path = (part ? req.path.replace(`/${part}`, `/${encodeURIComponent(target.id)}`) : req.path) + query;
  const { seen, ...body } = req.body || {};
  const own = (x: unknown) => { const r = remote(x); return r?.m === m ? r.id : x; };
  for (const k of ['item', 'task', 'sig']) if (dismiss && body[k]) body[k] = own(body[k]);
  if (Array.isArray(body.group)) body.group = body.group.map(own);
  // Only discard the cached Codex screen that the user dismissed. A fresh list
  // from the owner can restore it if the question really is still open.
  const removeCached = () => {
    if (path !== '/api/dismiss' || body.item !== target.id) return false;
    const cache = got.get(m.id);
    const item = cache?.cards.items.find(i => i.id === target.id);
    if (!cache || item?.agent !== 'codex' || item.source !== 'screen') return false;
    cache.cards.items = cache.cards.items.filter(i => i !== item);
    cache.rev = '';
    changed();
    return true;
  };
  try {
    const r = await send(m, req.method, path, req.method === 'GET' ? undefined : body, seen);
    if (path === '/api/dismiss' && (r.data?.removed || r.status === 404 && r.data?.error === 'This card does not wait any more.')) {
      removeCached();
      void read(m);
      return res.json({ removed: true });
    }
    if (req.method !== 'GET') void read(m);
    if (r.type.includes('json')) res.status(r.status).json(r.data); else res.status(r.status).type(r.type).send(r.data);
  } catch (e) {
    if (removeCached()) return res.json({ removed: true, localOnly: true });
    res.status(502).json({ error: req.method === 'GET' ? `${m.name}: ${(e as Error).message}` : `No answer from ${m.name} (${(e as Error).message}). The action can still have happened. Read the card again before you repeat it.` });
  }
}

// ---------- requests from another machine ----------
const ALLOWED = (method: string, path: string) => method === 'GET' && /^\/api\/(permits|review)$/.test(path) || ['GET', 'POST', 'PATCH', 'DELETE'].includes(method) && CARD.test(path)
  || method === 'POST' && ['/api/dismiss', '/api/dismiss/bring-back'].includes(path);
const peerRequests = new WeakSet<Request>();
// True for a request that another machine sent through receive: its answer holds the records of this machine only.
export const fromPeer = (req: Request) => peerRequests.has(req);
export interface Local { cards: () => Cards; card: (id: string) => Approval | undefined; item: (id: string) => PendingItem | undefined }
export function receive(local: Local) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || req.path !== LIST && req.path !== ACTION) return next();
    let m: Machine;
    try { m = transfer.peer(req); } catch (e) { return res.status(403).json({ error: (e as Error).message }); }
    if (req.path === LIST) {
      const c = local.cards();
      const cards = { ...c, approvals: c.approvals.map(a => ({ ...a, seen: cardVersion(a) })), items: c.items.map(i => ({ ...i, seen: itemVersion(i) })) };
      const rev = hash(cards);
      return res.json(rev === req.body.rev ? { rev } : { rev, cards });
    }
    const { method, path, body, seen } = req.body as { method: string; path: string; body?: Record<string, unknown>; seen?: { card?: string; item?: string; version?: string } };
    const clean = String(path || '').split('?')[0];
    if (!ALLOWED(method, clean)) return res.status(400).json({ error: 'This action does not work from another machine.' });
    if (seen && method !== 'GET') {
      const a = seen.card ? local.card(seen.card) : undefined, i = seen.item ? local.item(seen.item) : undefined;
      if (a?.state === 'pending' && cardVersion(a) !== seen.version || i?.state === 'pending' && itemVersion(i) !== seen.version)
        return res.status(409).json({ error: 'This card changed after you read it. Nothing ran. Read it again.' });
    }
    // from here on this is a request of the dashboard of this machine
    for (const h of ['x-taskboard-token', 'x-taskboard-peer-signature', 'x-tb-actor', 'x-tb-task-token', 'x-tb-mail-controller']) delete req.headers[h];
    req.headers.origin = URL_BASE; req.headers.referer = URL_BASE + '/'; req.headers['user-agent'] = `Taskboard on ${m.name}`;
    peerRequests.add(req);
    req.method = method; req.url = path; req.body = body || {};
    next();
  };
}
