import type { Group, Machine } from '../api';
import { chosenMachines, machineOf, pickMachine, setGroupFilter, useGroupFilter } from '../groupFilter';

// The machines whose groups show: All, or any of the machines. Shown when this server is paired with another machine.
export function MachineFilter({ machines, groups }: { machines: Machine[]; groups: Group[] }) {
  const f = useGroupFilter();
  if (machines.length < 2) return null;
  const known = machines.map(m => m.id), chosen = chosenMachines(f, known);
  return (
    <div className="gfilter" role="group" aria-label="Show the groups of these machines">
      <button type="button" className={chosen.length ? '' : 'on'} aria-pressed={!chosen.length} title="Show the groups of all machines" onClick={() => setGroupFilter({ ...f, machines: [] })}>All <span>{groups.length}</span></button>
      {machines.map(m => { const on = chosen.includes(m.id); return (
        <button type="button" key={m.id} className={on ? 'on' : ''} aria-pressed={on} title={on ? `Take out the groups of ${m.name}` : chosen.length ? `Also show the groups of ${m.name}` : `Show only the groups of ${m.name}`} onClick={() => setGroupFilter(pickMachine(f, m.id, known))}>{m.name} <span>{groups.filter(g => machineOf(g) === m.id).length}</span></button>); })}
    </div>
  );
}
