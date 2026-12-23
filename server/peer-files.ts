// Files between paired machines, as raw bytes. peer-mail.ts keeps the messages and the files that wait, their ids and
// their results; this file moves the bytes of files that are too large for one JSON request.
// - streamFile(): a file of another machine for the dashboard. The bytes pass through without a total time limit. This
//   server sets the sandbox policy itself, so agent-written HTML never runs as the dashboard.
// - readRemote(): a named outbox file of a task on another machine.
// - upload() and mount(): a large file for an inbox there. A signed offer names the file, its size and its SHA-256. The
//   other machine answers with an upload id that works once, and checks the bytes that arrive.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type express from 'express';
import * as docs from './docs.ts';
import * as machines from './machines.ts';
import * as peerMail from './peer-mail.ts';
import * as transfer from './transfer.ts';

const IDLE_MS = Number(process.env.TASKBOARD_PEER_IDLE_MS) || 30_000;
const OFFER_MS = 60_000;
const KEEP = ['content-type', 'content-length', 'content-range', 'content-disposition', 'accept-ranges', 'etag', 'last-modified', 'cache-control'];
const tooLarge = () => new Error(`The file is larger than ${peerMail.MAX_FILE / 1024 / 1024} MB.`);

// Opens a file on the other machine. next() reads one part and gives up after IDLE_MS without data.
async function open(m: machines.Machine, path: string, headers: Record<string, string> = {}) {
  const stop = new AbortController();
  const timed = async <T>(work: Promise<T>): Promise<T> => {
    const timer = setTimeout(() => stop.abort(new Error(`no data for ${Math.round(IDLE_MS / 1000)} seconds`)), IDLE_MS);
    try { return await work; } finally { clearTimeout(timer); }
  };
  const t = await machines.target(m, 'GET', path);
  const r = await timed(fetch(t.url, { headers: { ...headers, 'accept-encoding': 'identity', ...t.headers }, signal: stop.signal }));
  const reader = r.body?.getReader();
  return { status: r.status, headers: r.headers, stop: () => stop.abort(),
    next: async (): Promise<Uint8Array | undefined> => { if (!reader) return undefined; const x = await timed(reader.read()); return x.done ? undefined : x.value; } };
}

// path: the address on the other server, for example /api/files/Users/… . Throws when the other machine gives no answer.
export async function streamFile(req: express.Request, res: express.Response, m: machines.Machine, path: string) {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  res.on('close', () => { if (!res.writableFinished) file?.stop(); });
  const ask: Record<string, string> = {};
  for (const h of ['range', 'if-none-match', 'if-modified-since', 'if-range']) { const v = req.get(h); if (v) ask[h] = v; }
  file = await open(m, path, ask);
  res.status(file.status);
  for (const h of KEEP) { const v = file.headers.get(h); if (v) res.setHeader(h, v); }
  res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-popups allow-forms');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // the reader stops while a slow browser catches up, and that time does not count as time without data
  for (let part = await file.next(); part; part = await file.next()) if (!res.write(part) && !res.destroyed) await Promise.race([once(res, 'drain'), once(res, 'close')]);
  res.end();
}

export async function readRemote(m: machines.Machine, taskId: string, name: string): Promise<Buffer> {
  if (!docs.sharedName(name)) throw new Error('Give one public file name from the task outbox.');
  const list = await machines.call(m, 'GET', `/api/tasks/${encodeURIComponent(taskId)}/docs`);
  const doc = Array.isArray(list.data?.outbox) ? list.data.outbox.find((d: any) => d.name === name) : undefined;
  if (!doc) throw new Error(`No file named ${name} in that outbox on ${m.name}.`);
  if (doc.size > peerMail.MAX_FILE) throw tooLarge();
  const file = await open(m, '/api/files' + String(doc.path).split('/').map(encodeURIComponent).join('/'));
  if (file.status !== 200) { file.stop(); throw new Error(`${m.name} answered ${file.status} for the file.`); }
  const parts: Uint8Array[] = [];
  let size = 0;
  for (let part = await file.next(); part; part = await file.next()) {
    size += part.length;
    if (size > peerMail.MAX_FILE) { file.stop(); throw tooLarge(); }
    parts.push(part);
  }
  return Buffer.concat(parts);
}

// ---------- the receiving side ----------
interface Offer { machine: string; id: string; to: string; from: unknown; name: string; size: number; hash: string; until: number }
const offers = new Map<string, Offer>();
export type Receive = (m: machines.Machine, item: { id: string; to: string; from: unknown; name: string }, data: Buffer) => Promise<peerMail.Result>;

export function mount(app: express.Express, receive: Receive) {
  app.post('/api/peer/file-offer', (req, res) => {
    let m: machines.Machine;
    try { m = transfer.peer(req); } catch (e) { return res.status(403).json({ error: (e as Error).message }); }
    const { id, to, from, name, size, hash } = req.body || {};
    if (typeof id !== 'string' || !id || typeof to !== 'string' || typeof name !== 'string' || !name) return res.status(400).json({ error: 'The offer is not complete.' });
    if (!Number.isInteger(size) || size < 0 || size > peerMail.MAX_FILE || !/^[a-f0-9]{64}$/.test(String(hash))) return res.status(400).json({ error: 'The file size or its SHA-256 is not valid.' });
    const done = peerMail.resultOf(m, id);
    if (done) return res.json({ result: done }); // it arrived before: the bytes are not needed again
    for (const [k, o] of offers) if (o.until < Date.now()) offers.delete(k);
    if (offers.size >= 32) return res.status(503).json({ error: 'Too many files are on their way.' }); // the sender keeps it and tries again
    const upload = randomUUID();
    offers.set(upload, { machine: m.id, id, to, from, name, size, hash, until: Date.now() + OFFER_MS });
    res.json({ upload });
  });
  app.put('/api/peer/file-upload/:upload', async (req, res) => {
    const offer = offers.get(req.params.upload), m = offer && machines.get(offer.machine), via = machines.viaLink.get(req);
    offers.delete(req.params.upload); // one use, also when it fails
    if (!offer || !m || offer.until < Date.now() || m.link && via?.id !== m.id) { res.status(403).json({ error: 'This upload id is not valid any more.' }); return; }
    try {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) { size += part.length; if (size > offer.size) throw new Error('The file is larger than its offer.'); parts.push(part); }
      const data = Buffer.concat(parts);
      if (data.length !== offer.size || peerMail.sha256(data) !== offer.hash) throw new Error('The file did not arrive whole.');
      res.json(await receive(m, offer, data));
    } catch (e) { res.status(400).json({ error: e instanceof Error ? e.message : String(e) }); }
  });
}
