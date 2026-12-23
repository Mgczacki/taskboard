// A 127.0.0.1 page of a task on another machine, opened in a browser on this machine.
//
//   browser → 127.0.0.1:<port> here → Taskboard there (machines.target: the machine link) → 127.0.0.1:<port> there
//
// Here (openPage): the dashboard asks for a page. This server sends a signed request to the other machine, gets a page
// key, and listens on 127.0.0.1, on the same port when it is free. The key stays in this process.
// There (openLocal, serveRequest, serveUpgrade): the port must belong to a running `tb run` process of that task. The
// program that listens on the port must be that process or its child. Each request carries the credential of
// the pair and the page key, and a key of a linked machine works only for that machine.
// Nothing is published on the tailnet for a page, and nothing listens on another address than 127.0.0.1.
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { PORT, TOKEN } from './config.ts';
import * as agents from './agents.ts';
import * as machineLink from './machine-link.ts';
import * as machines from './machines.ts';
import * as peer from './peer.ts';
import * as phone from './phone.ts';
import * as procs from './task-procs.ts';
import * as store from './store.ts';

const exec = promisify(execFile);
export const IDLE_MS = 30 * 60_000;
const RECHECK_MS = 5_000;
export const HTTP_PATH = '/api/peer/page', WS_PATH = '/ws/peer-page';
const KEY = 'x-tb-page-key', TARGET = 'x-tb-page-path', STATE = 'x-tb-page-state';
// The machine link refuses a request with an Origin and removes the Referer, so those of the page travel under own names.
const CARRIED = { origin: 'x-tb-page-origin', referer: 'x-tb-page-referer' };
// the Vite ports in ALLOWED_ORIGINS (index.ts): a page on 127.0.0.1:5173 would count as the dashboard
const DASHBOARD_PORTS = new Set([5173]);
const taskboardPort = (port: number) => port === PORT || port === phone.settings().port || port === machineLink.settings().port || DASHBOARD_PORTS.has(port);

// ---------- headers ----------
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const PRIVATE = /^(x-taskboard-|x-tb-|tailscale-|x-forwarded-)/;
// The headers that continue to the next server. The names that Connection lists are for one connection only.
export function passHeaders(h: IncomingHttpHeaders): Record<string, string | string[]> {
  const once = new Set(String(h.connection || '').toLowerCase().split(',').map(x => x.trim()));
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && !HOP.has(k) && !once.has(k) && !PRIVATE.test(k)) out[k] = v;
  return out;
}
// An address of the page server on one machine, as the other machine writes it. Another address stays as it is.
export function movePort(value: string, from: number, to: number): string {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' || !peer.isLoopback(u.hostname) || Number(u.port || 80) !== from) return value;
    return `http://127.0.0.1:${to}${value.replace(/^http:\/\/[^/?#]*/i, '')}`;
  } catch { return value; }
}

// ---------- on the machine of the task ----------
interface Grant { machine: string; task: string; port: number; used: number; checked: number }
const grants = new Map<string, Grant>();

// The programs that listen on a TCP port of this machine
async function listeners(port: number): Promise<number[]> {
  try { return (await exec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeout: 5000 })).stdout.split('\n').map(Number).filter(Boolean); }
  catch (e) { if ((e as { code?: unknown }).code === 1) return []; throw new Error('Could not read which program listens on the port (lsof).'); }
}
async function family(root: number): Promise<Set<number>> {
  const { stdout } = await exec('ps', ['-ax', '-o', 'pid=,ppid=,pgid='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
  const rows = stdout.trim().split('\n').map(l => l.trim().split(/\s+/).map(Number));
  const out = new Set([root]);
  for (const [pid, , pgid] of rows) if (pgid === root) out.add(pid);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (out.has(ppid) && !out.has(pid)) { out.add(pid); grew = true; } }
  return out;
}
// Throws when the port is not a page of this task now
async function check(taskId: string, port: number) {
  const t = store.get(taskId);
  if (!t || t.status === 'archived') throw new Error('The task does not exist or is archived.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port is not valid.');
  if (taskboardPort(port)) throw new Error(`Port ${port} belongs to Taskboard.`);
  const owner = procs.taskOwner(t, agents.baseEnv(t));
  const p = (await procs.refresh(owner)).find(x => x.state === 'running' && x.port === port);
  if (!p?.pid) throw new Error(`Port ${port} is not a running process of task #${t.num}. The agent starts it with: tb run <name> --port ${port} -- <command>`);
  const pids = await listeners(port);
  if (!pids.length) throw new Error(`The process ${p.name} does not listen on port ${port} yet.`);
  const own = await family(p.pid);
  if (pids.some(x => !own.has(x))) {
    // a child that left the process group still carries the mark of its process
    const marked = new Set(await procs.marked(owner.id, p.name));
    if (pids.some(x => !own.has(x) && !marked.has(x))) throw new Error(`Another program listens on port ${port}, not the process ${p.name} of task #${t.num}.`);
  }
  return p.name;
}
export async function openLocal(m: machines.Machine, taskId: string, port: number) {
  const name = await check(taskId, port);
  const now = Date.now();
  for (const [k, g] of grants) if (now - g.used > IDLE_MS) grants.delete(k);
  const key = randomBytes(32).toString('hex');
  grants.set(key, { machine: m.id, task: taskId, port, used: now, checked: now });
  return { key, name };
}
type Refusal = { state: 'expired' | 'stopped' | 'refused'; status: number; error: string };
async function grantOf(req: IncomingMessage): Promise<Grant | Refusal> {
  if (peer.viaFunnel(req) || req.headers['x-taskboard-token'] !== TOKEN) return { state: 'refused', status: 403, error: 'Only a paired machine opens a page.' };
  const key = String(req.headers[KEY] || ''), g = grants.get(key), now = Date.now(), m = g && machines.get(g.machine);
  if (!g || !m || now - g.used > IDLE_MS || machines.viaLink.get(req)?.id !== (m.link ? m.id : undefined)) { grants.delete(key); return { state: 'expired', status: 403, error: 'The page key is not valid any more.' }; }
  if (now - g.checked > RECHECK_MS) {
    try { await check(g.task, g.port); g.checked = now; } catch (e) { grants.delete(key); return { state: 'stopped', status: 502, error: (e as Error).message }; }
  }
  g.used = now;
  return g;
}
function upstream(req: IncomingMessage, g: Grant): RequestOptions | null {
  const path = Buffer.from(String(req.headers[TARGET] || ''), 'base64url').toString('utf8');
  if (!path.startsWith('/') || /[\r\n\0 ]/.test(path)) return null;
  // localhost: a dev server listens on 127.0.0.1 or on ::1
  const headers = passHeaders(req.headers);
  for (const [h, sent] of Object.entries(CARRIED)) { const v = req.headers[sent]; delete headers[h]; if (typeof v === 'string') headers[h] = v; }
  return { host: 'localhost', port: g.port, method: req.method, path, headers: { ...headers, host: `127.0.0.1:${g.port}` } };
}
export async function serveRequest(req: IncomingMessage, res: ServerResponse) {
  const refuse = (r: Refusal) => { res.writeHead(r.status, { 'content-type': 'application/json', [STATE]: r.state }); res.end(JSON.stringify({ error: r.error })); };
  req.pause();
  const g = await grantOf(req);
  if ('state' in g) return refuse(g);
  const to = upstream(req, g);
  if (!to) return refuse({ state: 'refused', status: 400, error: 'The page address is not valid.' });
  const up = httpRequest(to);
  relay(req, res, up, r => ({ ...passHeaders(r.headers), [STATE]: 'ok' }), e => {
    // the process may have ended since the last check
    void check(g.task, g.port).then(() => refuse({ state: 'refused', status: 502, error: `The page server did not answer: ${e.message}` }),
      () => { grants.delete(String(req.headers[KEY])); refuse({ state: 'stopped', status: 502, error: 'The page server stopped.' }); });
  });
}
export async function serveUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
  const g = await grantOf(req);
  const to = 'state' in g ? null : upstream(req, g);
  if (!to || 'state' in g) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
  const timer = setInterval(() => { g.used = Date.now(); }, 60_000); timer.unref();
  socket.on('close', () => clearInterval(timer));
  tunnel(socket, head, httpRequest({ ...to, headers: { ...to.headers as object, connection: 'Upgrade', upgrade: 'websocket' } }));
}

// ---------- both ends ----------
function relay(req: IncomingMessage, res: ServerResponse, up: ClientRequest, headers: (r: IncomingMessage) => Record<string, string | string[]>, failed: (e: Error) => void, answered?: (r: IncomingMessage) => boolean) {
  up.on('response', r => {
    if (answered?.(r)) { r.resume(); return; }
    res.writeHead(r.statusCode || 502, headers(r));
    r.on('error', () => res.destroy());
    r.pipe(res);
  });
  up.on('error', e => { if (res.headersSent) res.destroy(); else failed(e); });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  req.on('error', () => up.destroy());
  if (req.readableEnded) up.end(); else req.pipe(up);
}
function tunnel(socket: Duplex, head: Buffer, up: ClientRequest) {
  const end = () => { up.destroy(); socket.destroy(); };
  socket.on('error', end); up.on('error', end); socket.on('close', end);
  up.on('response', r => { socket.end(`HTTP/1.1 ${r.statusCode} ${r.statusMessage || ''}\r\nConnection: close\r\n\r\n`); r.resume(); });
  up.on('upgrade', (r, far, first) => {
    const lines = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
    for (const [k, v] of Object.entries(passHeaders(r.headers))) for (const x of [v].flat()) lines.push(`${k}: ${x}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    far.on('error', end); far.on('close', end);
    if (first.length) socket.write(first);
    if (head.length) far.write(head);
    far.pipe(socket); socket.pipe(far);
  });
  up.end();
}

// ---------- on the machine of the browser ----------
export interface OpenPage { id: string; machine: string; machineName: string; task: string; name: string; remotePort: number; port: number; opened: string }
interface Live extends OpenPage { key: string; server: Server; used: number; sockets: Set<Duplex>; renewing?: Promise<boolean> }
const pages = new Map<string, Live>();
const opening = new Map<string, Promise<Live>>();
const view = ({ id, machine, machineName, task, name, remotePort, port, opened }: OpenPage): OpenPage => ({ id, machine, machineName, task, name, remotePort, port, opened });
export const list = () => [...pages.values()].map(view);
export function close(id: string): boolean {
  const p = pages.get(id); if (!p) return false;
  pages.delete(id);
  p.server.close(); p.server.closeAllConnections();
  for (const s of p.sockets) s.destroy();
  return true;
}
export const closeAll = () => { for (const id of [...pages.keys()]) close(id); };
setInterval(() => {
  for (const p of pages.values()) if (!machines.get(p.machine) || !p.sockets.size && Date.now() - p.used > IDLE_MS) close(p.id);
}, 60_000).unref();

const answers = (port: number, host: string) => new Promise<boolean>(done => {
  const s = connect({ port, host });
  const end = (v: boolean) => { s.destroy(); done(v); };
  s.setTimeout(500, () => end(true)); s.once('connect', () => end(true)); s.once('error', () => end(false));
});
const listen = (server: Server, port: number) => new Promise<boolean>((done, fail) => {
  const bad = (e: NodeJS.ErrnoException) => ['EADDRINUSE', 'EACCES'].includes(e.code || '') && port ? done(false) : fail(e);
  server.once('error', bad); server.listen(port, '127.0.0.1', () => { server.off('error', bad); done(true); });
});

const escape = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
function problem(res: ServerResponse, status: number, text: string) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
  res.end(`<!doctype html><title>Page not available</title><body style="font:16px system-ui;max-width:40em;margin:4em auto"><h1 style="font-size:20px">Page not available</h1><p>${escape(text)}</p>`);
}
// Only this browser's own pages and links reach the listener. The Host check stops a web page that points its own name
// at 127.0.0.1. A request that another web site starts in the background is refused.
export function refuseBrowser(req: IncomingMessage, port: number, upgrade = false): string | null {
  const host = String(req.headers.host || '');
  if (!peer.isLoopback(peer.hostName(host)) || Number(host.split(':').pop()) !== port) return 'The address is not allowed.';
  const origin = req.headers.origin;
  if (origin) { try { if (!peer.isLoopback(new URL(origin).hostname)) return 'Another web site cannot use this page.'; } catch { return 'Another web site cannot use this page.'; } }
  else if (upgrade) return 'Another web site cannot use this page.';
  else if (req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate') {
    let own = false; try { own = peer.isLoopback(new URL(String(req.headers.referer)).hostname); } catch { /* no referer */ }
    if (!own) return 'Another web site cannot use this page.';
  }
  return null;
}
async function farRequest(p: Live, m: machines.Machine, req: IncomingMessage, path: string, extra: Record<string, string> = {}): Promise<ClientRequest> {
  const headers = passHeaders(req.headers);
  delete headers.host;
  for (const [h, sent] of Object.entries(CARRIED)) { const v = headers[h]; delete headers[h]; if (typeof v === 'string') headers[sent] = movePort(v, p.port, p.remotePort); }
  const t = await machines.target(m, req.method || 'GET', path), url = new URL(t.url);
  return (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: req.method,
    headers: { ...headers, ...extra, ...t.headers, [KEY]: p.key, [TARGET]: Buffer.from(req.url || '/').toString('base64url') } });
}
// The other Taskboard restarted, or the page was not used for a time: ask for a new key
function renew(p: Live, m: machines.Machine): Promise<boolean> {
  return p.renewing ||= peer.call<{ key: string }>(m, '/api/peer/pages/open', { task: p.task, port: p.remotePort })
    .then(r => { p.key = r.key; return true; }, () => false).finally(() => { p.renewing = undefined; });
}
async function forward(p: Live, req: IncomingMessage, res: ServerResponse, again = true): Promise<void> {
  const m = machines.get(p.machine);
  if (!m) return problem(res, 502, 'The machine is not paired any more.');
  const safe = (req.method === 'GET' || req.method === 'HEAD') && again;
  let far: ClientRequest;
  try { far = await farRequest(p, m, req, HTTP_PATH); } catch (e) { return problem(res, 502, (e as Error).message); }
  if (res.destroyed) { far.on('error', () => { /* the browser left */ }); far.destroy(); return; }
  relay(req, res, far, r => {
    const h = passHeaders(r.headers);
    if (typeof h.location === 'string') h.location = movePort(h.location, p.remotePort, p.port);
    return h;
  }, e => problem(res, 502, `${m.name} did not answer: ${e.message}`), r => {
    const state = r.headers[STATE];
    if (state === 'ok') return false;
    if (state === 'expired') {
      void renew(p, m).then(ok => { if (ok && safe) void forward(p, req, res, false); else if (ok) problem(res, 503, 'The connection was renewed. Send the form again.'); else problem(res, 502, `The page of ${m.name} is closed. Open it again in Taskboard.`); });
      return true;
    }
    problem(res, 502, state === 'stopped' ? `The page server on ${m.name} stopped.` : state === 'refused' ? `${m.name} could not load the page. Check that its server runs.` : `${m.name} answered ${r.statusCode}. Update Taskboard on that machine.`);
    if (state === 'stopped') setTimeout(() => close(p.id), 1000).unref();
    return true;
  });
}

async function start(m: machines.Machine, task: string, remotePort: number): Promise<Live> {
  const grant = await peer.call<{ key: string; name: string }>(m, '/api/peer/pages/open', { task, port: remotePort });
  const live = { id: randomUUID(), machine: m.id, machineName: m.name, task, name: grant.name, remotePort, port: 0, opened: new Date().toISOString(), key: grant.key, used: Date.now(), sockets: new Set<Duplex>() } as Live;
  const server = live.server = createServer((req, res) => {
    const bad = refuseBrowser(req, live.port);
    if (bad) return problem(res, 403, bad);
    live.used = Date.now();
    void forward(live, req, res);
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const now = machines.get(live.machine);
    if (!now || refuseBrowser(req, live.port, true)) return socket.destroy();
    live.sockets.add(socket);
    socket.on('close', () => { live.sockets.delete(socket); live.used = Date.now(); });
    farRequest(live, now, req, WS_PATH, { connection: 'Upgrade', upgrade: 'websocket' }).then(far => tunnel(socket, head, far), () => socket.destroy());
  });
  // the same port when nothing here answers on it, so links between the pages of the task keep working
  const same = !taskboardPort(remotePort) && !(await answers(remotePort, '127.0.0.1')) && !(await answers(remotePort, '::1'));
  if (!same || !await listen(server, remotePort)) {
    do { if (server.listening) await new Promise(r => server.close(r)); await listen(server, 0); } while (taskboardPort((server.address() as { port: number }).port));
  }
  live.port = (server.address() as { port: number }).port;
  pages.set(live.id, live);
  return live;
}
// `address` is a link as the agent wrote it, for example http://127.0.0.1:4523/experiment-status.html
export async function openPage(m: machines.Machine, task: string, address: string): Promise<{ url: string; page: OpenPage }> {
  let u: URL;
  try { u = new URL(address); } catch { throw new Error('The page address is not valid.'); }
  if (u.protocol !== 'http:' || !(peer.isLoopback(u.hostname) || u.hostname === '0.0.0.0')) throw new Error('Only an http://127.0.0.1 or http://localhost page opens this way.');
  const port = Number(u.port || 80), key = `${m.id}:${task}:${port}`;
  let p = [...pages.values()].find(x => x.machine === m.id && x.task === task && x.remotePort === port);
  if (!p) {
    const work = opening.get(key) || start(m, task, port).finally(() => opening.delete(key));
    opening.set(key, work);
    p = await work;
  }
  p.used = Date.now();
  return { url: `http://127.0.0.1:${p.port}${u.pathname}${u.search}${u.hash}`, page: view(p) };
}
