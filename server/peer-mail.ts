// Messages and files from a task here to a task on another machine. The request is signed with the token of this server
// (transfer.ts signedRequest), so the other server knows which paired machine sent it. It also names the sending task.
// Each item has an id. The other server keeps the result of each id, so a second try never delivers an item twice.
// When the other machine does not answer, the item waits in TB_DIR/peer-outbox/ and goes out when the machine is online
// again. The sending task gets a file in its inbox with the result. An item that waits a day is given up.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';
import * as docs from './docs.ts';
import * as inboxDelivery from './inbox-delivery.ts';
import * as machines from './machines.ts';
import * as store from './store.ts';
import * as transfer from './transfer.ts';

export const MAX_FILE = 100 * 1024 * 1024;
export const MAX_INLINE = 25 * 1024 * 1024; // the largest file in one JSON request (/api/peer/file)
// A larger file goes as raw bytes (peer-files.ts): base64 adds a third, and a signed JSON request must arrive in two minutes.
const RAW_OVER = 5 * 1024 * 1024;
export const KEEP_MS = 24 * 60 * 60_000;
const SEND_MS = 60_000; // the other server can resume the task before it types
// null: the user, on the dashboard
export interface Sender { id: string; num: number; title: string; controller?: boolean }
export interface Result { state: 'delivered' | 'queued' | 'failed'; reason?: string; path?: string; resumed?: boolean; warning?: string; waits?: boolean }
interface Item { id: string; kind: 'message' | 'file'; machine: string; to: string; ref: string; queued: string; from: Sender | null; text?: string; name?: string; data?: string; hash?: string }

export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export const senderOf = (t: store.Task): Sender => ({ id: t.id, num: t.num, title: t.title, ...(t.role === 'controller' ? { controller: true } : {}) });

const DIR = join(TB_DIR, 'peer-outbox');
const fileOf = (id: string) => join(DIR, `${id}.json`);
const waiting = new Map<string, Item>();
try {
  for (const f of readdirSync(DIR).filter(f => f.endsWith('.json'))) try { const i = JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Item; waiting.set(i.id, i); } catch { /* damaged */ }
} catch { /* nothing waits */ }
const keep = (i: Item) => {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(fileOf(i.id) + '.part', JSON.stringify(i), { mode: 0o600 }); renameSync(fileOf(i.id) + '.part', fileOf(i.id));
  waiting.set(i.id, i);
};
const drop = (i: Item) => { waiting.delete(i.id); rmSync(fileOf(i.id), { force: true }); };
export const waitingFor = (machineId: string) => [...waiting.values()].filter(i => i.machine === machineId).sort((a, b) => a.queued.localeCompare(b.queued));

// The other server did not answer, so nobody knows yet if it has the item. A later try with the same id is safe.
class NoAnswer extends Error {}
async function post(m: machines.Machine, i: Item): Promise<Result> {
  if (i.kind === 'file') {
    const data = Buffer.from(i.data!, 'base64'), r = data.length > RAW_OVER ? await upload(m, i, data) : undefined;
    if (r) return r;
    if (data.length > MAX_INLINE) throw new Error(`${m.name} runs an older Taskboard that takes files of at most ${MAX_INLINE / 1024 / 1024} MB. Update it first.`);
  }
  const path = `/api/peer/${i.kind}`;
  const signed = transfer.signedRequest(path, { id: i.id, to: i.to, from: i.from, ...(i.kind === 'message' ? { text: i.text } : { name: i.name, data: i.data, hash: i.hash }) });
  let r: Awaited<ReturnType<typeof machines.call>>;
  try { r = await machines.call(m, 'POST', path, signed.payload, signed.headers, SEND_MS); }
  catch (e) { throw new NoAnswer(`${m.name} does not answer (${e instanceof Error ? e.message : e}).`); }
  if (r.status === 200) return r.data as Result;
  if (r.status === 404) throw new Error(`${m.name} runs an older Taskboard. Update it to get ${i.kind === 'file' ? 'files' : 'messages'} from tasks on this machine.`);
  if (r.status >= 500) throw new NoAnswer(`${m.name} answered ${r.status}.`);
  throw new Error(`${m.name}: ${r.data?.error || r.status}`);
}

// The offer, then the bytes. Undefined: the other server is older and does not know offers.
async function upload(m: machines.Machine, i: Item, data: Buffer): Promise<Result | undefined> {
  const path = '/api/peer/file-offer', signed = transfer.signedRequest(path, { id: i.id, to: i.to, from: i.from, name: i.name, size: data.length, hash: i.hash });
  let status: number, answer: any;
  try {
    const offer = await machines.call(m, 'POST', path, signed.payload, signed.headers, SEND_MS);
    status = offer.status; answer = offer.data;
    if (status === 404) return undefined;
    if (status === 200 && answer?.result) return answer.result as Result;
    if (status === 200) {
      // at least 50 KB a second, and time for the other server to resume the task
      const r = await machines.open(m, `/api/peer/file-upload/${encodeURIComponent(answer.upload)}`, SEND_MS + Math.ceil(data.length / 50), { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(data) });
      status = r.status; answer = await r.json().catch(() => ({}));
    }
  } catch (e) { throw new NoAnswer(`${m.name} does not answer (${e instanceof Error ? e.message : e}).`); }
  if (status === 200) return answer as Result;
  if (status >= 500) throw new NoAnswer(`${m.name} answered ${status}.`);
  throw new Error(`${m.name}: ${answer?.error || status}`);
}

const waits = (reason: string): Result => ({ state: 'queued', waits: true, reason: `${reason} This machine keeps it and sends it when the other machine is online.` });
async function submit(item: Item): Promise<Result> {
  const m = machines.get(item.machine); if (!m) throw new Error(`Unknown machine ${item.machine}`);
  const before = waitingFor(m.id).length;
  if (before) { keep(item); void flush(m.id); return waits(`${before} earlier item${before > 1 ? 's' : ''} for ${m.name} wait${before > 1 ? '' : 's'} to go first.`); }
  try { return await post(m, item); }
  catch (e) { if (!(e instanceof NoAnswer)) throw e; keep(item); return waits(e.message); }
}
const base = (target: any, from: Sender | null) => {
  const s = machines.split(target.id)!;
  return { id: randomUUID(), machine: s.machine, to: s.id, ref: `${target.machine.address}#${target.num}`, queued: new Date().toISOString(), from };
};
// target: a task of another machine, as machines.remoteTasks() lists it
export const sendMessage = (target: any, text: string, from: Sender) => submit({ ...base(target, from), kind: 'message', text });
export async function sendFile(target: any, name: string, data: Buffer, from: Sender | null): Promise<Result> {
  if (data.length > MAX_FILE) throw new Error(`The file is larger than ${MAX_FILE / 1024 / 1024} MB.`);
  const item: Item = { ...base(target, from), kind: 'file', name, data: data.toString('base64'), hash: sha256(data) };
  const r = await submit(item);
  // a file that is there is not sent again, also when the agent was not told yet
  if (from && store.get(from.id)) docs.recordRemoteSend(from.id, name, target.id, item.ref);
  return r;
}

function tell(i: Item, what: string, reason = '') {
  if (!i.from || !store.get(i.from.id)) return;
  const item = i.kind === 'file' ? `file ${i.name}` : 'message';
  const name = `peer-${i.id.slice(0, 8)}-${what.replace(/\W+/g, '-')}.md`;
  try {
    docs.uploadSystem(i.from.id, name, `# Your ${item} to ${i.ref}: ${what}\n\nIt waited on this machine since ${i.queued}.${reason ? ` ${reason}` : ''}\n${i.text ? `\nMessage start:\n\n> ${i.text.slice(0, 300).replace(/\n/g, '\n> ')}\n` : ''}`);
    inboxDelivery.track(i.from.id, name);
  } catch (e) { console.error(`could not tell ${i.from.id} about ${i.id}`, e); }
}
const running = new Set<string>();
export async function flush(machineId: string) {
  if (running.has(machineId)) return;
  running.add(machineId);
  try {
    for (let i = waitingFor(machineId)[0]; i; i = waitingFor(machineId)[0]) {
      const m = machines.get(machineId);
      if (!m) { drop(i); tell(i, 'not sent', 'The machine is not paired any more.'); continue; }
      if (Date.now() - Date.parse(i.queued) > KEEP_MS) { drop(i); tell(i, 'not confirmed', 'The other machine did not confirm it for a day. Check there before you send it again.'); continue; }
      try { const r = await post(m, i); drop(i); tell(i, r.state === 'failed' ? 'not delivered' : 'sent', r.state === 'delivered' ? 'The task has it.' : r.reason); }
      catch (e) { if (e instanceof NoAnswer) return; drop(i); tell(i, 'not delivered', e instanceof Error ? e.message : String(e)); }
    }
  } finally { running.delete(machineId); }
}
setInterval(() => {
  for (const id of new Set([...waiting.values()].map(i => i.machine))) {
    const old = Date.now() - Date.parse(waitingFor(id)[0].queued) > KEEP_MS;
    if (old || !machines.get(id) || machines.stateOf(id)?.online) void flush(id);
  }
}, 3000).unref();

// ---------- the receiving side ----------
// The result of each id, so a repeated request gets the first answer. A request that still runs is shared.
const SEEN = join(TB_DIR, 'peer-received.json');
let seen: [string, Result][] = []; try { seen = JSON.parse(readFileSync(SEEN, 'utf8')); } catch { /* first start */ }
const active = new Map<string, Promise<Result>>();
const keyOf = (m: machines.Machine, id: string) => `${m.identity || m.id}:${id}`;
export const resultOf = (m: machines.Machine, id: string) => seen.find(x => x[0] === keyOf(m, id))?.[1];
export async function once(key: string, run: () => Promise<Result>): Promise<Result> {
  const done = seen.find(x => x[0] === key); if (done) return done[1];
  const now = active.get(key); if (now) return now;
  const p = run().then(r => {
    seen = [...seen.slice(-1999), [key, r]];
    writeFileSync(SEEN + '.part', JSON.stringify(seen), { mode: 0o600 }); renameSync(SEEN + '.part', SEEN);
    return r;
  }).finally(() => active.delete(key));
  active.set(key, p); return p;
}
// The sending task as this server writes it: studio#12
export function senderRef(m: machines.Machine, from: Sender) { return from.controller ? `the controller of ${machines.tagOf(m).address}` : `${machines.tagOf(m).address}#${from.num}`; }
export function checkSender(x: any): Sender | null {
  if (x === null || x === undefined) return null;
  if (typeof x.id !== 'string' || !x.id || x.id.length > 200 || !Number.isInteger(x.num)) throw new Error('The sending task is not valid.');
  return { id: x.id, num: x.num, title: String(x.title || '').replace(/[\r\n"[\]]+/g, ' ').slice(0, 200), ...(x.controller === true ? { controller: true } : {}) };
}
