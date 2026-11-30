// Phone access (docs/phone-app-plan.md). A second listener on 127.0.0.1 (PORT + 1 by default) that `tailscale serve`
// publishes on the tailnet with HTTPS. Tailscale is the first layer. The second layer is a device cookie for each phone,
// which the user gets with a one-time pairing code and revokes in Settings > Phone access.
//
// The gate on that listener:
// - removes the agent headers (x-taskboard-token, x-tb-actor, x-tb-task-token, x-tb-mail-controller), so an agent can
//   never act through it;
// - refuses the agent-only routes (/api/hooks/*, /ws/cdp/*);
// - serves the app files (no data) to anyone, and every /api or /ws request only with a valid device cookie, except
//   the pairing routes;
// - accepts an Origin only when it is https:// and equals the phone address;
// - needs the Tailscale-User-Login header that `tailscale serve` adds (not Tailscale Funnel), unless Settings turns it off;
// - then sets Origin and Referer to the local origin, so a paired phone counts as the dashboard (fromDashboard).
// The device secret is never in a URL, a log line or the page's JavaScript (HttpOnly cookie). The server keeps its SHA-256.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Duplex } from 'node:stream';
import { join } from 'node:path';
import type { Express, Request } from 'express';
import { HOST, PORT, TB_DIR, URL_BASE } from './config.ts';

export interface PushSubscriptionJSON { endpoint: string; keys: { p256dh: string; auth: string } }
export interface Device {
  id: string; name: string; created: string; lastSeen?: string; secretHash: string;
  // the tailnet login that paired this phone (Tailscale-User-Login); later requests must carry the same login
  login?: string; userAgent?: string; push?: PushSubscriptionJSON; pushAt?: string;
}
export interface PhoneSettings { enabled: boolean; port: number; origin: string; requireTailnetLogin: boolean }
interface State { settings: PhoneSettings; devices: Device[] }

export const COOKIE = 'tb_phone';
export const COOKIE_DAYS = 90;
export const CODE_MS = 5 * 60_000;
export const CODE_TRIES = 5;
// letters and digits without 0 O 1 I L: about 5 bits each, 8 characters
const CODE_SET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;
const AGENT_HEADERS = ['x-taskboard-token', 'x-tb-actor', 'x-tb-task-token', 'x-tb-mail-controller'];

const file = () => join(TB_DIR, 'phone.json');
const defaults = (): State => ({ settings: { enabled: false, port: PORT + 1, origin: '', requireTailnetLogin: true }, devices: [] });
let state: State | null = null;
function load(): State {
  if (state) return state;
  const d = defaults();
  try {
    if (existsSync(file())) {
      const raw = JSON.parse(readFileSync(file(), 'utf8'));
      state = { settings: { ...d.settings, ...(raw.settings || {}) }, devices: Array.isArray(raw.devices) ? raw.devices : [] };
      return state;
    }
  } catch (e) { console.error(`${new Date().toISOString()} phone.json could not be read: ${(e as Error).message}`); }
  state = d;
  return state;
}
function save() {
  const tmp = file() + '.tmp';
  writeFileSync(tmp, JSON.stringify(load(), null, 2), { mode: 0o600 });
  renameSync(tmp, file());
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const settings = () => ({ ...load().settings });
// what the dashboard sees of a device: never the hash and never the push keys
export const publicDevice = (d: Device) => ({ id: d.id, name: d.name, created: d.created, lastSeen: d.lastSeen, login: d.login, userAgent: d.userAgent, push: !!d.push, pushAt: d.pushAt });
export const devices = () => load().devices;
export const device = (id: string) => load().devices.find(d => d.id === id);

export function updateSettings(patch: Partial<PhoneSettings>): PhoneSettings {
  const s = load().settings;
  if (patch.enabled !== undefined) s.enabled = patch.enabled === true;
  if (patch.requireTailnetLogin !== undefined) s.requireTailnetLogin = patch.requireTailnetLogin !== false;
  if (patch.port !== undefined) {
    const p = Number(patch.port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535 || p === PORT) throw new Error(`Give a port from 1024 to 65535 that is not ${PORT}.`);
    s.port = p;
  }
  if (patch.origin !== undefined) {
    const o = String(patch.origin).trim().replace(/\/+$/, '');
    if (o) {
      let u: URL;
      try { u = new URL(o); } catch { throw new Error('Give the phone address as https://<name>.<tailnet>.ts.net.'); }
      if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash) throw new Error('Give the phone address as https://<name>.<tailnet>.ts.net, with no path.');
      s.origin = u.origin;
    } else s.origin = '';
  }
  save();
  return { ...s };
}

export function revoke(id: string): boolean {
  const st = load(); const n = st.devices.length;
  st.devices = st.devices.filter(d => d.id !== id);
  if (st.devices.length === n) return false;
  save(); return true;
}
export function setPush(id: string, sub: PushSubscriptionJSON | null) {
  const d = device(id); if (!d) return false;
  if (sub) { d.push = sub; d.pushAt = new Date().toISOString(); } else { delete d.push; delete d.pushAt; }
  save(); return true;
}
// for test runs and for tests that start fresh
export function resetForTest() { state = null; codes.clear(); failures.length = 0; }

// ---------- pairing codes (in memory only: a restart ends them) ----------
const codes = new Map<string, { expires: number; tries: number }>();
const failures: number[] = [];
export function newCode(now = Date.now()): { code: string; expires: string } {
  for (const [c, x] of codes) if (x.expires <= now) codes.delete(c);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_SET[randomInt(CODE_SET.length)];
  codes.clear(); // one code at a time: a new code ends the old one
  codes.set(code, { expires: now + CODE_MS, tries: 0 });
  return { code, expires: new Date(now + CODE_MS).toISOString() };
}
export const normalizeCode = (s: string) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// Wrong codes count against the open code (CODE_TRIES ends it) and against all pairing (20 in 10 minutes stops pairing
// for that time), so a device on the tailnet cannot guess the code.
export function pair(input: { code: string; name: string; login?: string; userAgent?: string }, now = Date.now()): { device: Device; secret: string } | { error: string } {
  while (failures.length && failures[0] < now - 10 * 60_000) failures.shift();
  if (failures.length >= 20) return { error: 'Too many wrong codes. Wait 10 minutes, then make a new code on the Mac.' };
  const code = normalizeCode(input.code);
  const open = [...codes.entries()].find(([, x]) => x.expires > now);
  if (!open) { failures.push(now); return { error: 'No pairing code is open. Make a new code in Settings > Phone access on the Mac.' }; }
  if (!same(code, open[0])) {
    failures.push(now);
    if (++open[1].tries >= CODE_TRIES) { codes.delete(open[0]); return { error: 'Wrong code. The code has ended after 5 wrong entries. Make a new code on the Mac.' }; }
    return { error: 'Wrong code.' };
  }
  codes.delete(open[0]);
  const secret = randomBytes(32).toString('base64url');
  const d: Device = {
    id: randomBytes(8).toString('hex'), name: String(input.name || '').trim().slice(0, 60) || 'Phone',
    created: new Date(now).toISOString(), lastSeen: new Date(now).toISOString(), secretHash: hash(secret),
    ...(input.login ? { login: input.login.slice(0, 200) } : {}), ...(input.userAgent ? { userAgent: input.userAgent.slice(0, 200) } : {}),
  };
  load().devices.push(d); save();
  return { device: d, secret };
}
export const cookieFor = (d: Device, secret: string) => `${COOKIE}=${d.id}.${secret}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${COOKIE_DAYS * 86400}`;
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}
// the device of a cookie, or undefined. The comparison of the hashes takes the same time for each device.
export function deviceFor(cookieHeader: string | undefined): Device | undefined {
  const v = cookieValue(cookieHeader, COOKIE); if (!v) return undefined;
  const dot = v.indexOf('.'); if (dot < 1) return undefined;
  const d = device(v.slice(0, dot)); if (!d) return undefined;
  return same(hash(v.slice(dot + 1)), d.secretHash) ? d : undefined;
}

// ---------- the gate ----------
// Requests that came through the phone listener, with the device (null: not paired yet). A WeakMap keyed by the request
// object, so a request on the local port cannot claim it with a header.
const viaPhone = new WeakMap<IncomingMessage, Device | null>();
export const phoneDevice = (req: IncomingMessage): Device | null | undefined => viaPhone.get(req);
export const isPhone = (req: IncomingMessage) => viaPhone.has(req);

// routes that an unpaired phone may call
const OPEN_API = new Set(['GET /api/phone/session', 'POST /api/phone/pair']);
export type GateResult = { ok: true } | { ok: false; status: number; error: string };
const header = (req: IncomingMessage, name: string) => { const v = req.headers[name]; return Array.isArray(v) ? v[0] : v; };
export function expectedOrigin(req: IncomingMessage): string {
  const s = load().settings;
  return s.origin || `https://${header(req, 'host') || ''}`;
}
// Checks one request on the phone listener and rewrites its headers. upgrade: a WebSocket request.
export function gate(req: IncomingMessage, upgrade = false, now = Date.now()): GateResult {
  for (const h of AGENT_HEADERS) delete req.headers[h];
  const path = (req.url || '/').split('?')[0];
  if (path.startsWith('/api/hooks/') || path.startsWith('/ws/cdp')) return { ok: false, status: 403, error: 'This route is for agents on the Mac only.' };
  const s = load().settings;
  const login = header(req, 'tailscale-user-login');
  if (s.requireTailnetLogin && !login) return { ok: false, status: 403, error: 'Phone access needs a request through tailscale serve on your tailnet.' };
  const origin = header(req, 'origin');
  const expected = expectedOrigin(req);
  if (origin && origin !== expected) return { ok: false, status: 403, error: 'origin not allowed' };
  if (upgrade && !origin) return { ok: false, status: 403, error: 'origin required' };
  const data = path.startsWith('/api/') || path.startsWith('/ws/');
  const d = deviceFor(header(req, 'cookie'));
  if (d && d.login && login && d.login !== login) return { ok: false, status: 403, error: 'This phone was paired by another tailnet user.' };
  if (data && !d && !OPEN_API.has(`${req.method} ${path}`)) return { ok: false, status: 401, error: 'Pair this phone first.' };
  // a state change from a browser always has an Origin; without one it is not the phone page
  if (data && !upgrade && req.method !== 'GET' && req.method !== 'HEAD' && !origin) return { ok: false, status: 403, error: 'origin required' };
  viaPhone.set(req, d || null);
  if (origin) req.headers.origin = URL_BASE;
  const referer = header(req, 'referer');
  if (referer) {
    if (referer === expected || referer.startsWith(expected + '/')) req.headers.referer = URL_BASE + referer.slice(expected.length);
    else delete req.headers.referer;
  }
  if (d && (!d.lastSeen || now - Date.parse(d.lastSeen) > 60_000)) { d.lastSeen = new Date(now).toISOString(); save(); }
  return { ok: true };
}

// ---------- the listener ----------
let listener: Server | null = null;
let listening: { port: number } | null = null;
let lastError = '';
export const status = () => ({ listening: !!listening, port: listening?.port, error: lastError || undefined });
interface Handlers { request: (req: IncomingMessage, res: ServerResponse) => void; upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void }
let handlers: Handlers | null = null;
export async function apply(h?: Handlers): Promise<void> {
  if (h) handlers = h;
  const s = load().settings;
  if (listener && (!s.enabled || listening?.port !== s.port)) {
    const l = listener; listener = null; listening = null;
    await new Promise<void>(resolve => { l.close(() => resolve()); l.closeAllConnections?.(); });
  }
  if (!s.enabled || listener || !handlers) return;
  const hs = handlers;
  const srv = createServer((req, res) => {
    const g = gate(req);
    if (!g.ok) { res.writeHead(g.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error: g.error })); return; }
    hs.request(req, res);
  });
  srv.on('upgrade', (req, socket, head) => {
    socket.on('error', () => { /* the client left */ });
    const g = gate(req, true);
    if (!g.ok) { socket.end(`HTTP/1.1 ${g.status} ${g.status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\n\r\n`); return; }
    hs.upgrade(req, socket, head);
  });
  listener = srv;
  await new Promise<void>(resolve => {
    srv.once('error', e => { lastError = `Cannot listen on ${HOST}:${s.port}: ${e.message}`; console.error(`${new Date().toISOString()} phone access: ${lastError}`); listener = null; resolve(); });
    srv.listen(s.port, HOST, () => { lastError = ''; listening = { port: s.port }; resolve(); });
  });
}

// ---------- routes ----------
interface Deps {
  // the desktop dashboard: a request on the local port from the Taskboard page (not a phone, not an agent)
  fromDashboard: (req: Request) => boolean;
  // a read by the dashboard (a same-origin GET has no Origin header: a2anotes/auth.ts human)
  dashboardRead: (req: Request) => boolean;
  pushKey: () => string;
  sendTest: (d: Device) => Promise<string>;
}
export function mount(app: Express, deps: Deps) {
  const local = (req: Request) => deps.fromDashboard(req) && !isPhone(req);
  app.get('/api/phone/session', (req, res) => {
    res.setHeader('cache-control', 'no-store');
    const d = phoneDevice(req);
    if (!isPhone(req)) return res.json({ via: 'local' });
    res.json({ via: 'phone', paired: !!d, ...(d ? { device: publicDevice(d), pushKey: deps.pushKey() } : {}) });
  });
  app.post('/api/phone/pair', (req, res) => {
    if (!isPhone(req)) return res.status(403).json({ error: 'Pair from the phone, at the phone address.' });
    const r = pair({ code: String(req.body?.code || ''), name: String(req.body?.name || ''), login: req.get('tailscale-user-login'), userAgent: req.get('user-agent') });
    if ('error' in r) return res.status(403).json({ error: r.error });
    res.setHeader('set-cookie', cookieFor(r.device, r.secret));
    res.json({ device: publicDevice(r.device) });
  });
  app.post('/api/phone/forget', (req, res) => {
    const d = phoneDevice(req); if (!d) return res.status(403).json({ error: 'Only a paired phone forgets itself.' });
    revoke(d.id); res.setHeader('set-cookie', clearCookie()); res.json({ ok: true });
  });
  app.post('/api/phone/push', (req, res) => {
    const d = phoneDevice(req); if (!d) return res.status(403).json({ error: 'Only a paired phone turns on its notifications.' });
    const sub = req.body?.subscription;
    if (sub === null) { setPush(d.id, null); return res.json({ device: publicDevice(d) }); }
    const ok = sub && typeof sub.endpoint === 'string' && typeof sub.keys?.p256dh === 'string' && typeof sub.keys?.auth === 'string';
    if (!ok) return res.status(400).json({ error: 'Give the push subscription of this browser.' });
    try { pushHost(sub.endpoint); } catch (e) { return res.status(400).json({ error: (e as Error).message }); }
    setPush(d.id, { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
    res.json({ device: publicDevice(d) });
  });
  app.post('/api/phone/push/test', async (req, res) => {
    const d = phoneDevice(req) || (local(req) ? device(String(req.body?.device || '')) : undefined);
    if (!d) return res.status(403).json({ error: 'Only a paired phone or the dashboard sends a test notification.' });
    if (!d.push) return res.status(409).json({ error: 'Notifications are off on this phone. Turn them on in the Phone tab.' });
    res.json({ result: await deps.sendTest(d) });
  });
  // the desktop dashboard only
  app.get('/api/phone', (req, res) => {
    if (isPhone(req) || !deps.dashboardRead(req)) return res.status(403).json({ error: 'Phone access is set on the dashboard of the Mac.' });
    res.setHeader('cache-control', 'no-store');
    res.json({ settings: settings(), status: status(), devices: devices().map(publicDevice), localPort: PORT });
  });
  app.put('/api/phone/settings', async (req, res) => {
    if (!local(req)) return res.status(403).json({ error: 'Phone access is set on the dashboard of the Mac.' });
    try { updateSettings(req.body || {}); } catch (e) { return res.status(400).json({ error: (e as Error).message }); }
    await apply();
    res.json({ settings: settings(), status: status() });
  });
  app.post('/api/phone/code', (req, res) => {
    if (!local(req)) return res.status(403).json({ error: 'Only the dashboard of the Mac makes a pairing code.' });
    if (!settings().enabled) return res.status(409).json({ error: 'Turn on phone access first.' });
    res.setHeader('cache-control', 'no-store');
    res.json(newCode());
  });
  app.delete('/api/phone/devices/:id', (req, res) => {
    if (!local(req)) return res.status(403).json({ error: 'Only the dashboard of the Mac revokes a phone.' });
    revoke(req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'No phone with that id.' });
  });
}

// The push services of the browsers that a phone can use. The server sends only to these hosts, so a paired device
// cannot make the server call a local address.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /\.notify\.windows\.com$/, /\.push\.apple\.com$/];
export function pushHost(endpoint: string): string {
  let u: URL;
  try { u = new URL(endpoint); } catch { throw new Error('The push address is not a URL.'); }
  if (u.protocol !== 'https:' || !PUSH_HOSTS.some(r => r.test(u.hostname))) throw new Error('The push address is not a known push service.');
  return u.hostname;
}
