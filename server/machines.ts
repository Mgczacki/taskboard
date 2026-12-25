// Other machines running their own Taskboard server. A machine is reached in one of two ways:
// - link: paired over Tailscale with a code (server/machine-link.ts). Its address comes from Tailscale for each request,
//   and each request carries a signature made with the key of the pair, never a token of the other machine.
// - url and token: an address and the other server's token (for example `tailscale serve --bg 4317`).
// This server polls each one, adds its tasks to the list with ids like "<machine>~<task id>", and forwards actions
// and terminals for those tasks to that machine with its token. Each machine keeps its own vault and tmux sessions.
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR, machineId } from './config.ts';
import * as machine from './machine.ts';
import * as store from './store.ts';
import * as tailnet from './tailnet.ts';
import { SEP, addressOf, fromOwner, isIdentity, slug, split, toLocal, type Fleet } from './addresses.ts';
export { SEP, split };

// link.device: the stable Tailscale device ID. link.dns: its DNS name, to find a device that was added again.
// link.key: the key of this pair (hex, 32 bytes). link.port: the link port of the other machine.
export interface Link { device: string; dns: string; key: string; port: number }
export interface Machine { id: string; name: string; url: string; token: string; identity?: string; link?: Link }
export interface MachineState { online: boolean; latency?: number; lastSeen?: string; error?: string; tasks: any[]; groups: any[] }

const FILE = join(TB_DIR, 'machines.json');
let machines: Machine[] = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : [];
const state = new Map<string, MachineState>();
const save = () => writeFileSync(FILE, JSON.stringify(machines, null, 2), { mode: 0o600 });
// changed: the tasks that changed. before: their status in the last poll, by id. groupsChanged: the groups of the machine changed. removed: the tasks that are gone.
export interface RemoteChange { changed: any[]; before: Map<string, string>; groupsChanged: boolean; removed?: string[] }
const listeners = new Set<(c: RemoteChange) => void>();
export const onRemoteChange = (fn: (c: RemoteChange) => void) => { listeners.add(fn); };
const tell = (c: RemoteChange) => listeners.forEach(f => f(c));

export const fleet = (): Fleet => ({ self: { name: machine.get().name, identity: machineId() }, peers: machines });
export const all = () => machines;
export const get = (id: string) => machines.find(m => m.id === id);
export const stateOf = (id: string) => state.get(id);
// One identity is one machine: an address of this machine, or a machine that is paired already, is refused.
function checkIdentity(identity: string | undefined, except?: string) {
  if (!identity) return;
  if (identity === machineId()) throw new Error('This address has the identity of this machine. If its Taskboard folder was copied from this machine, delete ~/.taskboard/machine-id there and restart that Taskboard.');
  const same = machines.find(m => m.identity === identity && m.id !== except);
  if (same) throw new Error(`This machine is already paired as ${same.name} (${same.id}).`);
}

// name: what the machine reports. key: the start of its ids on this server, which stays when the name changes.
export function add(name: string, url: string, token: string, identity?: string, key = name, link?: Link): Machine {
  checkIdentity(identity);
  // the id is the first part of an address (studio#12), so it is never the name of this machine
  const taken = (x: string) => x === 'local' || x === slug(machine.get().name) || machines.some(m => m.id === x);
  let id = slug(key), n = 2; while (taken(id)) id = `${slug(key)}-${n++}`;
  const m: Machine = { id, name, url: url.replace(/\/+$/, ''), token: token.trim(), identity, ...(link ? { link } : {}) };
  machines.push(m); save(); poll(m); return m;
}
// This machine sets its own name. A name that a paired machine has would make studio#12 mean two tasks.
export function checkOwnName(name: string) {
  if (slug(name) === slug(machine.get().name)) return;
  const same = machines.find(m => slug(m.name) === slug(name) || m.id === slug(name));
  if (same) throw new Error(`The paired machine ${same.name} already uses this name. Give this machine another name.`);
}
export function rememberIdentity(id: string, identity: string) {
  const m = get(id);
  if (!m) throw new Error('Unknown machine.');
  if (m.identity && m.identity !== identity) throw new Error('The target machine identity changed.');
  if (!m.identity) { checkIdentity(identity, id); m.identity = identity; save(); }
}
// A machine paired over the link. A machine with the same identity that is paired already keeps its id and name and
// changes to the link (this replaces an address and a token from before). Returns the machine.
export function addLinked(name: string, identity: string, link: Link): Machine {
  if (identity === machineId()) throw new Error('This is the identity of this machine.');
  const known = machines.find(m => m.identity === identity);
  if (known) { known.link = link; known.url = `tailscale://${link.dns || link.device}`; known.token = ''; save(); poll(known); return known; }
  return add(name, `tailscale://${link.dns || link.device}`, '', identity, name, link);
}
export const linked = () => machines.filter(m => m.link);
// The requests that came through the link listener, with the machine that the link checked. A WeakMap keyed by the
// request object, so a request on the local port cannot claim a machine with a header.
export const viaLink = new WeakMap<object, Machine>();
export function remove(id: string) { machines = machines.filter(m => m.id !== id); state.delete(id); save(); tell({ changed: [], before: new Map(), groupsChanged: true }); }

// The signature of a link request: the identity of this machine, the time and an HMAC of the method, the path and the time.
// The body is not in it: Tailscale (WireGuard) protects the bytes between the two devices, and the receiver checks
// the device with tailscale whois. Requests signed like a transfer (transfer.ts signedRequest) also cover the body.
export const LINK_HEADER = 'x-taskboard-link';
export const linkSignature = (key: string, method: string, path: string, at: number) => createHmac('sha256', key).update(`${method.toUpperCase()} ${path}\n${at}`).digest('hex');
const linkValue = (m: Machine, method: string, path: string) => { const at = Date.now(); return `${machineId()}.${at}.${linkSignature(m.link!.key, method, path, at)}`; };
const peerSignature = (key: string, path: string, body: unknown) => createHmac('sha256', key).update(path + '\n' + JSON.stringify(body)).digest('hex');

// A paired machine that is reached by an address that is not on this computer must use HTTPS or the link.
export const secure = (m: Machine) => {
  if (m.link) return true;
  try { const u = new URL(m.url); return u.protocol === 'https:' || u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname); } catch { return false; }
};
// Where a request to this machine goes now, and the headers that authenticate it. ws: a WebSocket address.
export async function target(m: Machine, method: string, path: string, ws = false): Promise<{ url: string; headers: Record<string, string> }> {
  // an older server reads the token of a socket from the address only
  if (!m.link) return { url: (ws ? m.url.replace(/^http/, 'ws') : m.url) + path + (ws ? (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(m.token) : ''), headers: { 'x-taskboard-token': m.token } };
  const ip = await tailnet.addressOf(m.link.device, m.link.dns);
  if (!ip) throw new Error(`${m.name} is not on the tailnet now (Tailscale knows no address for it).`);
  const host = ip.includes(':') ? `[${ip}]` : ip;
  // sign the path as it goes on the wire (a space becomes %20), because the receiver checks the path that it gets
  const u = new URL(path, 'http://link'), sent = u.pathname + u.search;
  return { url: `${ws ? 'ws' : 'http'}://${host}:${m.link.port}${sent}`, headers: { [LINK_HEADER]: linkValue(m, method, sent) } };
}

export async function call(m: Machine, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, timeoutMs = 8000) {
  const t = await target(m, method, path);
  const extra = { ...headers };
  // a request signed like a transfer: over the link, the key of the pair signs it (transfer.ts peer checks it)
  if (m.link && extra['x-taskboard-peer-signature']) extra['x-taskboard-peer-signature'] = peerSignature(m.link.key, path, body);
  const r = await fetch(t.url, { method, headers: { 'content-type': 'application/json', ...t.headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text(); let data: any; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, type: r.headers.get('content-type') || 'application/json' };
}

// The same request with the answer as a stream: a file keeps its bytes and its type.
export async function open(m: Machine, path: string, timeoutMs = 120_000, init: RequestInit = {}) {
  const t = await target(m, init.method || 'GET', path);
  return fetch(t.url, { ...init, headers: { ...(init.headers as Record<string, string> || {}), ...t.headers }, signal: AbortSignal.timeout(timeoutMs) } as RequestInit);
}

// The machine of a task or a group, as the page and tb show it
export const tagOf = (m: Machine) => ({ id: m.id, name: m.name, address: addressOf(m, fleet()) });
const tag = (m: Machine, t: any) => ({ ...t, id: m.id + SEP + t.id, machine: tagOf(m), parent: t.parent ? m.id + SEP + t.parent : undefined, waitSig: t.waitSig ? m.id + SEP + t.waitSig : undefined });

// The groups that a machine owns, as this server shows them: the group id and the tasks have ids of this server.
export const viewGroup = (m: Machine, g: any) => ({ ...g, id: m.id + SEP + g.id, machine: tagOf(m),
  tasks: (g.tasks || []).map((t: string) => fromOwner(t, m, fleet())), manager: g.manager ? fromOwner(g.manager, m, fleet()) : undefined });
// The answer of GET or POST /api/manager/<group> on the machine that owns the group, with ids of this server.
// An audit line can name something that is not a task (user, controller), so only an id of a known task changes.
export function viewManager(m: Machine, d: any) {
  const task = (id: unknown) => typeof id !== 'string' ? id : split(id) ? toLocal(id, fleet()) : state.get(m.id)?.tasks.some(t => t.id === m.id + SEP + id) ? m.id + SEP + id : id;
  const line = (a: any) => ({ ...a, group: m.id + SEP + a.group, actor: task(a.actor), target: task(a.target) });
  return { ...d, ...(d.group ? { group: Array.isArray(d.group.tasks) ? viewGroup(m, d.group) : line(d.group) } : {}),
    ...(d.manager ? { manager: tag(m, d.manager) } : {}), ...(Array.isArray(d.actions) ? { actions: d.actions.map(line) } : {}) };
}
export const remoteGroups = () => machines.flatMap(m => (state.get(m.id)?.groups || []).map(g => viewGroup(m, g)));

// The server at this address can change. A machine that comes online reports its identity before its data is used.
// Each machine sets its own name (Settings there), so this server takes the name that the machine reports.
const CHECK_MS = 10_000;
const checked = new Map<string, number>();
async function checkPeer(m: Machine) {
  const r = await call(m, 'GET', '/api/info');
  if (r.status === 200 && isIdentity(r.data?.machineId)) { checkIdentity(r.data.machineId, m.id); rememberIdentity(m.id, r.data.machineId); }
  const name = r.status === 200 && typeof r.data?.machine === 'string' ? r.data.machine.trim() : '';
  if (name && name !== m.name && machines.includes(m)) { m.name = name; save(); }
  checked.set(m.id, Date.now());
}

export async function poll(m: Machine) {
  const prev = state.get(m.id);
  const start = Date.now();
  try {
    if (!prev?.online || !m.identity || Date.now() - (checked.get(m.id) || 0) > CHECK_MS) await checkPeer(m);
    const [tasks, groups] = await Promise.all([call(m, 'GET', '/api/tasks'), call(m, 'GET', '/api/groups?own=1')]);
    if (tasks.status !== 200) throw new Error(typeof tasks.data === 'object' ? tasks.data.error : String(tasks.status));
    // A peer also lists tasks from its own peers. Import only the tasks it owns.
    const tagged = (tasks.data as any[]).filter(t => !t.machine).map(t => tag(m, t));
    // a new name, or a new address after another machine took the name, changes how every task and group reads
    const was = prev?.tasks[0]?.machine, now = tagOf(m), renamed = !!was && (was.name !== now.name || was.address !== now.address);
    const changed = tagged.filter(t => { const o = prev?.tasks.find(x => x.id === t.id); return !o || renamed || o.updated !== t.updated || o.status !== t.status || o.waitMin !== t.waitMin; });
    // a peer also lists the groups of its own peers, marked with machine
    const owned = Array.isArray(groups.data) ? groups.data.filter((g: any) => !g.machine) : prev?.groups || [];
    // groups of this machine name its tasks by identity, so they also read differently once the machine is online
    const groupsChanged = !prev?.online || renamed || JSON.stringify(owned) !== JSON.stringify(prev?.groups || []);
    const before = new Map<string, string>((prev?.tasks || []).map(t => [t.id, t.status]));
    if (!machines.includes(m)) return; // removed while this poll ran
    state.set(m.id, { online: true, latency: Date.now() - start, lastSeen: new Date().toISOString(), tasks: tagged, groups: owned });
    const removed = (prev?.tasks || []).filter(o => !tagged.some(t => t.id === o.id)).map(o => o.id);
    if (changed.length || groupsChanged || removed.length) tell({ changed, before, groupsChanged, removed });
  } catch (e) {
    state.set(m.id, { online: false, lastSeen: prev?.lastSeen, error: e instanceof Error ? e.message : String(e), tasks: prev?.tasks || [], groups: prev?.groups || [] });
    if (prev?.online !== false) tell({ changed: [], before: new Map(), groupsChanged: false });
  }
}
setInterval(() => machines.forEach(m => poll(m)), 2000).unref();
machines.forEach(m => poll(m));

export const remoteTasks = () => machines.flatMap(m => state.get(m.id)?.tasks || []);

// A member of a group file (addresses.ts toStored): a task of this machine, or the last known state of a task of another one.
export function member(stored: string): { task: any; ref: string } {
  const id = toLocal(stored, fleet());
  const own = store.get(id); if (own) return { task: own, ref: `#${own.num}` };
  const s = split(id), task = s && state.get(s.machine)?.tasks.find(t => t.id === id);
  return { task, ref: task ? `${task.machine.address}#${task.num}` : `#${id}` };
}
