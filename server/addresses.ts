// Addresses of tasks and groups across machines. Each machine counts its own task numbers from 1, so "#12" alone names a
// task on this machine only. There are three forms of an address:
//   studio#12            what people and tb write. Each machine sets its own name, and every paired machine uses that name.
//                        The id here, studio-d93b and the start of the identity also work.
//   studio~fix-login-12  an id on this server. "studio" is the id that this server gave the paired machine.
//   <identity>~<id>      what group files and other machines get. The identity (config.ts machineId) never changes and
//                        is the same on every machine, so a rename or a second pairing does not break it.
// This module is pure: index.ts gives it the machines (fleet()).
export const SEP = '~';
// id: the key of the machine on this server, it never changes. name: the name that the machine reports (/api/info).
export interface Peer { id: string; name: string; identity?: string }
export interface Fleet { self: { name: string; identity: string }; peers: Peer[] }

const IDENTITY = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const isIdentity = (s: unknown): s is string => typeof s === 'string' && IDENTITY.test(s);
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24).replace(/-$/, '') || 'machine';

export function split(id: string) { const i = id.indexOf(SEP); return i > 0 ? { machine: id.slice(0, i), id: id.slice(i + 1) } : null; }

// No service gives out the names, so two machines can have one name. The first characters of the identity then tell them
// apart. studio-d93b means the same machine on every server.
const withIdentity = (m: { name: string; identity?: string }) => m.identity ? `${slug(m.name)}-${m.identity.slice(0, 4).toLowerCase()}` : undefined;
// The machine part of an address, as this server writes it: the name of the machine when no other machine here has it.
export function addressOf(p: Peer, fleet: Fleet): string {
  const name = slug(p.name);
  const taken = name === 'local' || name === slug(fleet.self.name) || fleet.peers.some(x => x.id !== p.id && (x.id === name || slug(x.name) === name));
  return taken ? withIdentity(p) || p.id : name;
}

// The machine that `ref` names: 'local', the id of a paired machine, or an error that says what to write.
export function machineOf(ref: string, fleet: Fleet): string {
  const want = ref.trim().toLowerCase();
  const hits = new Set<string>();
  if (want === 'local' || slug(fleet.self.name) === slug(want) || withIdentity(fleet.self) === want || fleet.self.identity.toLowerCase() === want) hits.add('local');
  for (const p of fleet.peers) if (p.id === want || slug(p.name) === slug(want) || withIdentity(p) === want || p.identity?.toLowerCase() === want) hits.add(p.id);
  if (!hits.size && /^[a-f0-9-]{6,}$/.test(want)) {
    if (fleet.self.identity.toLowerCase().startsWith(want)) hits.add('local');
    for (const p of fleet.peers) if (p.identity?.toLowerCase().startsWith(want)) hits.add(p.id);
  }
  if (hits.size === 1) return [...hits][0];
  const known = [`${slug(fleet.self.name)} (this machine, ${fleet.self.identity.slice(0, 8)})`, ...fleet.peers.map(p => `${addressOf(p, fleet)}${p.identity ? ` (${p.identity.slice(0, 8)})` : ''}`)].join(', ');
  throw new Error(hits.size ? `More than one machine is called ${ref}. Add the start of its identity. Machines: ${known}.` : `No machine ${ref}. Machines: ${known}.`);
}

// An id from a group file or from another machine, as an id on this server. An unknown machine keeps its identity.
export function toLocal(id: string, fleet: Fleet): string {
  const s = split(id); if (!s) return id;
  if (s.machine === fleet.self.identity) return s.id;
  const p = fleet.peers.find(x => x.identity === s.machine);
  return p ? p.id + SEP + s.id : id;
}
// An id on this server, as the id that group files keep. A task of this machine keeps its plain id.
export function toStored(id: string, fleet: Fleet): string {
  const s = split(id); if (!s) return id;
  if (s.machine === fleet.self.identity || s.machine === 'local') return s.id;
  if (isIdentity(s.machine)) return id;
  const p = fleet.peers.find(x => x.id === s.machine);
  if (!p) throw new Error(`No machine ${s.machine}.`);
  if (!p.identity) throw new Error(`${p.name} did not report its identity yet. Wait until it is online. An older Taskboard there needs an update.`);
  return p.identity + SEP + s.id;
}
// The same id as `owner` writes it in its own group files: its own tasks are plain, every other task has an identity.
export function toOwner(id: string, owner: Peer, fleet: Fleet): string {
  const stored = toStored(id, fleet), s = split(stored);
  if (!s) return fleet.self.identity + SEP + stored;
  return s.machine === owner.identity ? s.id : stored;
}
// An id in an answer of `owner`: plain means a task of the owner.
export const fromOwner = (id: string, owner: Peer, fleet: Fleet) => split(id) ? toLocal(id, fleet) : owner.id + SEP + id;

// A task reference: 12, #12, an id, studio#12, studio~id. A number without a machine never means another machine's task.
export function findTask<T extends { id: string; num: number; machine?: { id: string } }>(ref: string, tasks: T[], fleet: Fleet): T {
  const text = ref.trim(), hash = text.indexOf('#'), s = split(text);
  if (hash > 0 || s) {
    // studio~id is an id of this server, so the key of a machine comes before a name there
    const machine = hash < 1 && fleet.peers.some(p => p.id === s!.machine) ? s!.machine : machineOf(hash > 0 ? text.slice(0, hash) : s!.machine, fleet), rest = hash > 0 ? text.slice(hash + 1) : s!.id;
    const t = tasks.find(x => (x.machine?.id || 'local') === machine && (hash > 0 ? String(x.num) === rest : x.id === (machine === 'local' ? '' : machine + SEP) + rest));
    if (!t) throw new Error(`No task ${ref}.`);
    return t;
  }
  const n = text.replace(/^#/, '');
  const t = tasks.find(x => !x.machine && (String(x.num) === n || x.id === text));
  if (t) return t;
  const others = tasks.filter(x => x.machine && String(x.num) === n).map(x => { const p = fleet.peers.find(p => p.id === x.machine!.id); return `${p ? addressOf(p, fleet) : x.machine!.id}#${x.num}`; });
  throw new Error(`No task ${ref} on this machine.${others.length ? ` Other machines have that number: ${others.join(', ')}.` : ''}`);
}
