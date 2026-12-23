// The machine link: two Taskboards on two machines of one Tailscale user, without another program between them.
//
// - Taskboard opens the link port (4318 by default) only on the Tailscale addresses of this machine. It never opens it
//   on 0.0.0.0, Wi-Fi or Ethernet. When Tailscale stops, the port closes; when the addresses change, it moves.
// - For each request, `tailscale whois` names the device and the user at the remote address. Only the Tailscale user of
//   this machine passes.
// - Pairing: one dashboard shows a code, the other dashboard sends it with the identity of its machine. The first
//   machine makes a key for the pair and sends it back over the tailnet. Neither machine gets the other's token.
// - Each later request carries the header x-taskboard-link (machines.ts target): the identity of the sending machine,
//   the time and an HMAC of the method, the path and the time with the key of the pair.
// - A request that passes gets the local token, as if `tb` sent it: a paired machine has the rights of the local user
//   (the user's decision for the first version). Agent routes (/api/hooks/*, /ws/cdp) and the link settings stay closed.
// The link is off by default (Settings > Machine link). Its state is in ~/.taskboard/link.json.
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Duplex } from 'node:stream';
import { join } from 'node:path';
import type { Express, Request } from 'express';
import { PORT, TB_DIR, TOKEN, machineId } from './config.ts';
import * as machine from './machine.ts';
import * as machines from './machines.ts';
import * as tailnet from './tailnet.ts';
import { isIdentity } from './addresses.ts';

export interface LinkSettings { enabled: boolean; port: number }
export const DEFAULT_PORT = 4318;
export const CODE_MS = 10 * 60_000;
export const CODE_TRIES = 5;
const CODE_SET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;
export const MAX_AGE_MS = 120_000;
const RECHECK_MS = 30_000;
const AGENT_HEADERS = ['x-taskboard-token', 'x-tb-actor', 'x-tb-task-token', 'x-tb-mail-controller'];
const PAIR_PATH = '/link/pair';

const file = () => join(TB_DIR, 'link.json');
let saved: LinkSettings | null = null;
export function settings(): LinkSettings {
  if (saved) return { ...saved };
  const d: LinkSettings = { enabled: false, port: DEFAULT_PORT };
  try { if (existsSync(file())) saved = { ...d, ...JSON.parse(readFileSync(file(), 'utf8')) }; } catch (e) { console.error(`${new Date().toISOString()} link.json could not be read: ${(e as Error).message}`); }
  saved ||= d;
  return { ...saved };
}
export function updateSettings(patch: Partial<LinkSettings>): LinkSettings {
  const s = settings();
  if (patch.enabled !== undefined) s.enabled = patch.enabled === true;
  if (patch.port !== undefined) {
    const p = Number(patch.port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535 || p === PORT) throw new Error(`Give a port from 1024 to 65535 that is not ${PORT}.`);
    s.port = p;
  }
  saved = s;
  const tmp = file() + '.tmp';
  writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  renameSync(tmp, file());
  return { ...s };
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const header = (req: IncomingMessage, name: string) => { const v = req.headers[name]; return Array.isArray(v) ? v[0] : v; };

// ---------- pairing codes (in memory only: a restart ends them) ----------
const codes = new Map<string, { expires: number; tries: number }>();
const failures: number[] = [];
export function newCode(now = Date.now()) {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_SET[randomInt(CODE_SET.length)];
  codes.clear(); // one code at a time
  codes.set(code, { expires: now + CODE_MS, tries: 0 });
  return { code, expires: new Date(now + CODE_MS).toISOString() };
}
const normalizeCode = (s: string) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// Wrong codes count against the open code (CODE_TRIES ends it) and against all pairing (20 in 10 minutes stops it).
function useCode(input: string, now = Date.now()): string | undefined {
  while (failures.length && failures[0] < now - 10 * 60_000) failures.shift();
  if (failures.length >= 20) return 'Too many wrong codes. Wait 10 minutes, then make a new code.';
  const open = [...codes.entries()].find(([, x]) => x.expires > now);
  if (!open) { failures.push(now); return 'No pairing code is open on that machine. Make a code there in Settings > Machine link.'; }
  if (!same(normalizeCode(input), open[0])) {
    failures.push(now);
    if (++open[1].tries >= CODE_TRIES) { codes.delete(open[0]); return 'Wrong code. The code has ended after 5 wrong entries. Make a new code.'; }
    return 'Wrong code.';
  }
  codes.delete(open[0]);
  return undefined;
}
export function resetForTest() { saved = null; codes.clear(); failures.length = 0; }

// ---------- the gate ----------
export type GateResult = { ok: true; machine?: machines.Machine; pairing?: tailnet.Who } | { ok: false; status: number; error: string };
// Checks one request on the link port. The device must belong to the Tailscale user of this machine. Then either the
// request is the pairing request, or it has a valid signature of a paired machine.
export async function gate(req: IncomingMessage, now = Date.now()): Promise<GateResult> {
  const path = (req.url || '/').split('?')[0];
  const who = await tailnet.whois(req.socket.remoteAddress || '');
  if (!who) return { ok: false, status: 403, error: 'Tailscale does not know this device.' };
  const self = (await tailnet.status()).self;
  if (!self || who.user !== self.user) return { ok: false, status: 403, error: 'Only devices of the same Tailscale user can link.' };
  if (header(req, 'origin')) return { ok: false, status: 403, error: 'The link does not take browser requests.' };
  if (path === PAIR_PATH) return req.method === 'POST' ? { ok: true, pairing: who } : { ok: false, status: 405, error: 'Use POST.' };
  const [identity, at, signature] = String(header(req, machines.LINK_HEADER) || '').split('.');
  const m = machines.linked().find(x => x.identity === identity);
  if (!m || !signature) return { ok: false, status: 401, error: 'This machine is not paired. Pair it again in Settings > Machine link.' };
  if (!Number.isFinite(Number(at)) || Math.abs(now - Number(at)) > MAX_AGE_MS) return { ok: false, status: 401, error: 'The link signature is too old. Check the clocks of both machines.' };
  if (!same(signature, machines.linkSignature(m.link!.key, req.method || 'GET', req.url || '/', Number(at)))) return { ok: false, status: 401, error: 'The link signature is not valid. Pair the machines again.' };
  if (path.startsWith('/api/hooks/') || path.startsWith('/ws/cdp') || path.startsWith('/api/link')) return { ok: false, status: 403, error: 'This route is for this machine only.' };
  // the device was added to the tailnet again: the key proves the machine, so follow the new device
  if (m.link!.device !== who.device) { m.link = { ...m.link!, device: who.device, dns: who.dns }; machines.addLinked(m.name, m.identity!, m.link); }
  return { ok: true, machine: m };
}
// The request goes on as the local user: the agent headers go, the local token comes in.
function admit(req: IncomingMessage, m: machines.Machine) {
  for (const h of AGENT_HEADERS) delete req.headers[h];
  delete req.headers.origin; delete req.headers.referer;
  req.headers['x-taskboard-token'] = TOKEN;
  machines.viaLink.set(req, m);
}

// The pairing request on the link port: { code, identity, name, port }. The answer has the key of the pair.
async function pairRequest(req: IncomingMessage, res: ServerResponse, who: tailnet.Who) {
  const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  let body: any;
  try {
    let text = '';
    for await (const chunk of req) { text += chunk; if (text.length > 4096) return send(413, { error: 'Too large.' }); }
    body = JSON.parse(text);
  } catch { return send(400, { error: 'Send JSON.' }); }
  const identity = String(body?.identity || '');
  if (!isIdentity(identity)) return send(400, { error: 'Send the identity of the machine.' });
  const port = Number(body?.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return send(400, { error: 'Send the link port of the machine.' });
  const wrong = useCode(String(body?.code || ''));
  if (wrong) return send(403, { error: wrong });
  const key = randomBytes(32).toString('hex');
  try {
    machines.addLinked(String(body?.name || '').trim().slice(0, 60) || who.dns.split('.')[0] || 'machine', identity, { device: who.device, dns: who.dns, key, port });
  } catch (e) { return send(409, { error: (e as Error).message }); }
  const self = (await tailnet.status()).self!;
  send(200, { key, identity: machineId(), name: machine.get().name, port: settings().port, device: self.id, dns: self.dns });
}

// The dashboard of this machine pairs with the machine of a Tailscale device, with the code that machine shows.
export async function pairWith(input: { device: string; code: string; port?: number }) {
  const s = settings();
  if (!s.enabled || !listening.length) throw new Error('Turn on the machine link on this machine first.');
  const st = await tailnet.status(true);
  const d = st.peers.find(p => p.id === input.device);
  if (!d) throw new Error('Choose a device of your tailnet.');
  if (!st.self || d.user !== st.self.user) throw new Error('That device belongs to another Tailscale user.');
  const ip = d.addresses.find(a => !a.includes(':')) || d.addresses[0];
  if (!ip) throw new Error(`${d.name} has no Tailscale address.`);
  const port = Number(input.port) || DEFAULT_PORT;
  let r: Response;
  try {
    r = await fetch(`http://${ip.includes(':') ? `[${ip}]` : ip}:${port}${PAIR_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ code: input.code, identity: machineId(), name: machine.get().name, port: s.port }),
    });
  } catch (e) { throw new Error(`${d.name} does not answer on port ${port}. Turn on the machine link there. (${(e as Error).message})`); }
  const data: any = await r.json().catch(() => ({}));
  if (r.status !== 200) throw new Error(data?.error || `${d.name} answered ${r.status}.`);
  if (!isIdentity(data?.identity) || !/^[a-f0-9]{64}$/.test(data?.key || '')) throw new Error(`${d.name} did not answer like a Taskboard.`);
  return machines.addLinked(String(data.name || d.name).slice(0, 60), data.identity, { device: d.id, dns: d.dns, key: data.key, port: Number(data.port) || port });
}

// ---------- the listener ----------
interface Handlers { request: (req: IncomingMessage, res: ServerResponse) => void; upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void }
let handlers: Handlers | null = null;
let listening: { address: string; server: Server }[] = [];
let lastError = '';
let timer: NodeJS.Timeout | null = null;
export const status = () => ({ listening: listening.map(l => l.address), port: settings().port, error: lastError || undefined });

function listener(h: Handlers): Server {
  const srv = createServer((req, res) => {
    void gate(req).then(g => {
      if (!g.ok) { res.writeHead(g.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error: g.error })); return; }
      if (g.pairing) return void pairRequest(req, res, g.pairing);
      admit(req, g.machine!);
      h.request(req, res);
    }, () => { res.writeHead(500); res.end(); });
  });
  srv.on('upgrade', (req, socket, head) => {
    socket.on('error', () => { /* the other machine left */ });
    void gate(req).then(g => {
      if (!g.ok || !g.machine) { socket.end(`HTTP/1.1 ${g.ok ? 405 : g.status} Refused\r\nConnection: close\r\n\r\n`); return; }
      admit(req, g.machine);
      h.upgrade(req, socket, head);
    }, () => socket.destroy());
  });
  return srv;
}
async function close() {
  const old = listening; listening = [];
  await Promise.all(old.map(l => new Promise<void>(resolve => { l.server.close(() => resolve()); l.server.closeAllConnections?.(); })));
}
// Opens, moves or closes the link port to match the settings and the Tailscale addresses of this machine.
export async function apply(h?: Handlers): Promise<void> {
  if (h) handlers = h;
  if (!timer) { timer = setInterval(() => { void apply(); }, RECHECK_MS); timer.unref(); }
  const s = settings();
  const st = s.enabled ? await tailnet.status(true) : undefined;
  const want = st?.running ? st.self!.addresses : [];
  if (s.enabled && !st?.running) lastError = st?.error || 'Tailscale is not running.';
  const unchanged = listening.length === want.length && listening.every(l => want.includes(l.address)) && listening.every(l => (l.server.address() as any)?.port === s.port);
  if (unchanged && (listening.length || !s.enabled)) { if (listening.length) lastError = ''; return; }
  await close();
  if (!s.enabled || !handlers || !want.length) return;
  const errors: string[] = [];
  for (const address of want) {
    const srv = listener(handlers);
    await new Promise<void>(resolve => {
      srv.once('error', e => { errors.push(`${address}:${s.port}: ${e.message}`); resolve(); });
      srv.listen(s.port, address, () => { listening.push({ address, server: srv }); resolve(); });
    });
  }
  lastError = errors.length ? `Cannot listen on ${errors.join(', ')}` : '';
  if (lastError) console.error(`${new Date().toISOString()} machine link: ${lastError}`);
}

// ---------- routes (the dashboard of this machine only) ----------
interface Deps { fromDashboard: (req: Request) => boolean; dashboardRead: (req: Request) => boolean }
export function mount(app: Express, deps: Deps) {
  const local = (req: Request) => deps.fromDashboard(req) && !machines.viaLink.has(req);
  const read = (req: Request) => deps.dashboardRead(req) && !machines.viaLink.has(req);
  const refuse = (res: any) => res.status(403).json({ error: 'The machine link is set on the dashboard of this machine.' });
  app.get('/api/link', async (req, res) => {
    if (!read(req)) return refuse(res);
    res.setHeader('cache-control', 'no-store');
    const st = await tailnet.status();
    res.json({
      settings: settings(), status: status(),
      tailscale: { installed: !!tailnet.program(), running: st.running, error: st.error, name: st.self?.name, dns: st.self?.dns, addresses: st.self?.addresses || [] },
      machines: machines.linked().map(m => ({ id: m.id, name: m.name, dns: m.link!.dns, port: m.link!.port, online: !!machines.stateOf(m.id)?.online, error: machines.stateOf(m.id)?.error })),
    });
  });
  app.put('/api/link/settings', async (req, res) => {
    if (!local(req)) return refuse(res);
    try { updateSettings(req.body || {}); } catch (e) { return res.status(400).json({ error: (e as Error).message }); }
    await apply();
    res.json({ settings: settings(), status: status() });
  });
  app.post('/api/link/code', (req, res) => {
    if (!local(req)) return refuse(res);
    if (!settings().enabled || !listening.length) return res.status(409).json({ error: 'Turn on the machine link first. Tailscale must be running.' });
    res.setHeader('cache-control', 'no-store');
    res.json(newCode());
  });
  // the devices of the same Tailscale user that could run Taskboard
  app.get('/api/link/devices', async (req, res) => {
    if (!read(req)) return refuse(res);
    const st = await tailnet.status(true);
    if (!st.running) return res.json({ devices: [], error: st.error });
    const paired = new Set(machines.linked().map(m => m.link!.device));
    res.json({ devices: st.peers.filter(p => p.user === st.self!.user && !['android', 'iOS'].includes(p.os || '')).map(p => ({ id: p.id, name: p.name, dns: p.dns, online: p.online, os: p.os, paired: paired.has(p.id) })) });
  });
  app.post('/api/link/pair', async (req, res) => {
    if (!local(req)) return refuse(res);
    try {
      const m = await pairWith({ device: String(req.body?.device || ''), code: String(req.body?.code || ''), port: req.body?.port });
      res.json({ id: m.id, name: m.name });
    } catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });
}
