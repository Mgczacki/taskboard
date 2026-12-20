// Other machines running their own Taskboard server (for example over Tailscale: `tailscale serve --bg 4317`).
// This server polls each one, adds its tasks to the list with ids like "<machine>~<task id>", and forwards actions
// and terminals for those tasks to that machine with its token. Each machine keeps its own vault and tmux sessions.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR, machineId } from './config.ts';
import * as machine from './machine.ts';
import * as store from './store.ts';
import { SEP, addressOf, fromOwner, isIdentity, slug, split, toLocal, type Fleet } from './addresses.ts';
export { SEP, split };

export interface Machine { id: string; name: string; url: string; token: string; identity?: string }
export interface MachineState { online: boolean; latency?: number; lastSeen?: string; error?: string; tasks: any[]; groups: any[] }

const FILE = join(TB_DIR, 'machines.json');
let machines: Machine[] = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : [];
const state = new Map<string, MachineState>();
const save = () => writeFileSync(FILE, JSON.stringify(machines, null, 2), { mode: 0o600 });
// changed: the tasks that changed. before: their status in the last poll, by id. groupsChanged: the groups of the machine changed.
export interface RemoteChange { changed: any[]; before: Map<string, string>; groupsChanged: boolean }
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
export function add(name: string, url: string, token: string, identity?: string, key = name): Machine {
  checkIdentity(identity);
  // the id is the first part of an address (studio#12), so it is never the name of this machine
  const taken = (x: string) => x === 'local' || x === slug(machine.get().name) || machines.some(m => m.id === x);
  let id = slug(key), n = 2; while (taken(id)) id = `${slug(key)}-${n++}`;
  const m: Machine = { id, name, url: url.replace(/\/+$/, ''), token: token.trim(), identity };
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
export function remove(id: string) { machines = machines.filter(m => m.id !== id); state.delete(id); save(); tell({ changed: [], before: new Map(), groupsChanged: true }); }

export async function call(m: Machine, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, timeoutMs = 8000) {
  const r = await fetch(m.url + path, { method, headers: { 'content-type': 'application/json', 'x-taskboard-token': m.token, ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text(); let data: any; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, type: r.headers.get('content-type') || 'application/json' };
}

// The same request with the answer as a stream: a file keeps its bytes and its type.
export const open = (m: Machine, path: string, timeoutMs = 120_000) => fetch(m.url + path, { headers: { 'x-taskboard-token': m.token }, signal: AbortSignal.timeout(timeoutMs) });

// The machine of a task or a group, as the page and tb show it
export const tagOf = (m: Machine) => ({ id: m.id, name: m.name, address: addressOf(m, fleet()) });
const tag = (m: Machine, t: any) => ({ ...t, id: m.id + SEP + t.id, machine: tagOf(m), parent: t.parent ? m.id + SEP + t.parent : undefined });

// The groups that a machine owns, as this server shows them: the group id and the tasks have ids of this server.
export const viewGroup = (m: Machine, g: any) => ({ ...g, id: m.id + SEP + g.id, machine: tagOf(m),
  tasks: (g.tasks || []).map((t: string) => fromOwner(t, m, fleet())), manager: g.manager ? fromOwner(g.manager, m, fleet()) : undefined });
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
    if (changed.length || groupsChanged) tell({ changed, before, groupsChanged });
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
