// What the dashboard shows: the tasks and groups of the visible machines, without the groups that the user hid.
// A group follows the machine that owns it. A task follows the machine that it runs on.
// A view choice of this browser or app, saved in localStorage 'tb-group-filter'; other windows follow. It changes no
// group, no task and no count of waiting tasks. Kept apart from api.ts, so tests/group-filter.test.ts can run it.
import { useSyncExternalStore } from 'react';
import type { Group } from './api';

// machines: show only these machines, empty for no such choice. off: the hidden machines, read when machines is empty.
// So a machine that is paired later shows, unless "Only" is on. hidden: hideKey() of each hidden group.
export interface GroupFilter { machines: string[]; off: string[]; hidden: string[] }
type G = Pick<Group, 'id' | 'created' | 'machine'>;
const ALL: GroupFilter = { machines: [], off: [], hidden: [] };
const STORE = 'tb-group-filter';

export const LOCAL = 'local'; // the id of this machine in GET /api/machines
export const machineOf = (g: { machine?: { id: string } }) => g.machine?.id ?? LOCAL;
// with the creation time: a new group that gets the id of a deleted group is not hidden
export const hideKey = (g: G) => `${g.id}|${g.created}`;

export function parseFilter(s: string | null): GroupFilter {
  const texts = (x: unknown) => Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : [];
  try { const d = JSON.parse(s || '{}'); return { machines: texts(d?.machines), off: texts(d?.off), hidden: texts(d?.hidden) }; } catch { return ALL; }
}

// The machines out of view. A saved machine that no longer exists does not count, and a choice that would leave no
// machine means all machines.
export function machinesOff(f: GroupFilter, known: string[]): Set<string> {
  const only = f.machines.filter(m => known.includes(m));
  const off = only.length ? known.filter(m => !only.includes(m)) : known.filter(m => f.off.includes(m));
  return new Set(off.length < known.length ? off : []);
}
// Only: shows one machine. The same click again shows all machines.
export function onlyMachine(f: GroupFilter, id: string, known: string[]): GroupFilter {
  const off = machinesOff(f, known), alone = off.size > 0 && known.every(k => off.has(k) !== (k === id));
  return { ...f, machines: alone ? [] : [id], off: [] };
}
// Hide or show one machine. The last visible machine stays.
export function hideMachine(f: GroupFilter, id: string, hide: boolean, known: string[]): GroupFilter {
  const off = machinesOff(f, known);
  if (hide) off.add(id); else off.delete(id);
  return known.every(k => off.has(k)) ? f : { ...f, machines: [], off: [...off] };
}
export const allMachines = (f: GroupFilter): GroupFilter => ({ ...f, machines: [], off: [] });
export const onMachines = <T extends { machine?: { id: string } }>(list: T[], off: Set<string>): T[] => off.size ? list.filter(x => !off.has(machineOf(x))) : list;

export const awayText = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'} on hidden machines`;

// The machines whose tasks a Canvas view leaves out. A view of hand-picked tasks shows them all. So does a group of a
// hidden machine, which opens only from a link.
export function offInView(view: string, groups: Group[], off: Set<string>): Set<string> {
  const g = view.startsWith('g:') ? groups.find(x => x.id === view.slice(2)) : undefined;
  return view.startsWith('t:') || (g && off.has(machineOf(g))) ? new Set() : off;
}

export const setHidden = (f: GroupFilter, g: G, hide: boolean): GroupFilter => {
  const rest = f.hidden.filter(k => k !== hideKey(g));
  return { ...f, hidden: hide ? [...rest, hideKey(g)] : rest };
};

// shown: the groups to list. hidden: the groups that the user hid, on the visible machines. other: how many groups the
// machine choice leaves out.
export function splitGroups<T extends G>(groups: T[], f: GroupFilter, known: string[]): { shown: T[]; hidden: T[]; other: number } {
  const off = new Set(f.hidden);
  const on = onMachines(groups, machinesOff(f, known));
  return { shown: on.filter(g => !off.has(hideKey(g))), hidden: on.filter(g => off.has(hideKey(g))), other: groups.length - on.length };
}

// The tasks of the shown groups and the tasks in no group (the Graph page with lanes by group).
export function tasksOfShown<T extends { id: string }>(tasks: T[], groups: Group[], shown: Group[]): T[] {
  if (shown.length === groups.length) return tasks;
  const inShown = new Set(shown.flatMap(g => g.tasks)), inAny = new Set(groups.flatMap(g => g.tasks));
  return tasks.filter(t => inShown.has(t.id) || !inAny.has(t.id));
}

// The order of all groups after the visible ones change places. The groups out of view keep their places.
export function mergeOrder(all: string[], visible: string[]): string[] {
  const set = new Set(visible); let i = 0;
  return all.map(id => set.has(id) ? visible[i++] : id);
}

const read = () => { try { return localStorage.getItem(STORE); } catch { return null; } };
let filter = parseFilter(typeof localStorage === 'undefined' ? null : read());
const subs = new Set<() => void>();
const apply = (f: GroupFilter) => { filter = f; subs.forEach(s => s()); };
export const groupFilter = () => filter;
export function setGroupFilter(f: GroupFilter) { try { localStorage.setItem(STORE, JSON.stringify(f)); } catch { /* storage off */ } apply(f); }
if (typeof window !== 'undefined') addEventListener('storage', e => { if (e.key === STORE || e.key === null) apply(parseFilter(read())); });
export const useGroupFilter = () => useSyncExternalStore(cb => { subs.add(cb); return () => { subs.delete(cb); }; }, groupFilter);
