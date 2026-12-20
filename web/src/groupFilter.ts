// Which groups the dashboard shows: the groups of the chosen machines, without the groups that the user hid.
// A view choice of this browser or app, saved in localStorage 'tb-group-filter'; other windows follow. It changes no
// group, no task and no count of waiting tasks. Kept apart from api.ts, so tests/group-filter.test.ts can run it.
import { useSyncExternalStore } from 'react';
import type { Group } from './api';

// machines: keys of the chosen machines, empty for all. hidden: hideKey() of each hidden group.
export interface GroupFilter { machines: string[]; hidden: string[] }
type G = Pick<Group, 'id' | 'created' | 'machine'>;
const ALL: GroupFilter = { machines: [], hidden: [] };
const STORE = 'tb-group-filter';

export const LOCAL = 'local'; // the id of this machine in GET /api/machines
export const machineOf = (g: Pick<Group, 'machine'>) => g.machine?.id ?? LOCAL;
// with the creation time: a new group that gets the id of a deleted group is not hidden
export const hideKey = (g: G) => `${g.id}|${g.created}`;

export function parseFilter(s: string | null): GroupFilter {
  const texts = (x: unknown) => Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : [];
  try { const d = JSON.parse(s || '{}'); return { machines: texts(d?.machines), hidden: texts(d?.hidden) }; } catch { return ALL; }
}

// The chosen machines that still exist. None left (for example, the machine was removed) means all machines.
export const chosenMachines = (f: GroupFilter, known: string[]) => f.machines.filter(m => known.includes(m));

// A click on a machine: the first click shows only that machine, the next ones add or take out a machine.
// No machine left, or every machine chosen, means all machines.
export function pickMachine(f: GroupFilter, id: string, known: string[]): GroupFilter {
  const now = chosenMachines(f, known);
  const next = now.includes(id) ? now.filter(m => m !== id) : [...now, id];
  return { ...f, machines: known.every(k => next.includes(k)) ? [] : next };
}

export const setHidden = (f: GroupFilter, g: G, hide: boolean): GroupFilter => {
  const rest = f.hidden.filter(k => k !== hideKey(g));
  return { ...f, hidden: hide ? [...rest, hideKey(g)] : rest };
};

// shown: the groups to list. hidden: the groups that the user hid, on the chosen machines. other: how many groups the
// machine choice leaves out.
export function splitGroups<T extends G>(groups: T[], f: GroupFilter, known: string[]): { shown: T[]; hidden: T[]; other: number } {
  const chosen = chosenMachines(f, known), off = new Set(f.hidden);
  const on = chosen.length ? groups.filter(g => chosen.includes(machineOf(g))) : groups;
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
