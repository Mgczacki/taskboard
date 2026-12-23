import type { Machine } from '../api';
import { allMachines, groupFilter, hideMachine, machinesOff, onlyMachine, setGroupFilter, useGroupFilter } from '../groupFilter';

// The machine filter (groupFilter.ts): the buttons of a machine row in the sidebar, and the label in the top bar.
// Both show only when this server is paired with another machine.
export function MachineButtons({ m, machines }: { m: Machine; machines: Machine[] }) {
  const f = useGroupFilter();
  if (machines.length < 2) return null;
  const known = machines.map(x => x.id), off = machinesOff(f, known), hidden = off.has(m.id), only = !hidden && off.size === known.length - 1;
  return <>
    <button type="button" className={`gopen ${only ? 'on' : ''}`} aria-pressed={only} title={only ? 'Show the tasks and groups of all machines' : `Show only the tasks and groups of ${m.name}`} onClick={() => setGroupFilter(onlyMachine(groupFilter(), m.id, known))}>Only</button>
    {hidden ? <button type="button" className="gopen on" title={`Show the tasks and groups of ${m.name} again`} onClick={() => setGroupFilter(hideMachine(groupFilter(), m.id, false, known))}>Show</button>
      : <button type="button" className="gopen" disabled={only} title={only ? 'This is the only visible machine' : `Hide the tasks and groups of ${m.name}. Its tasks keep running.`} onClick={() => setGroupFilter(hideMachine(groupFilter(), m.id, true, known))}>Hide</button>}
  </>;
}

export function MachineFilterLabel({ machines }: { machines: Machine[] }) {
  const f = useGroupFilter(), off = machinesOff(f, machines.map(m => m.id));
  if (!off.size) return null;
  const on = machines.filter(m => !off.has(m.id)), names = (l: Machine[]) => l.map(m => m.name).join(', ');
  const text = on.length === 1 ? `Only ${on[0].name}` : `Hidden: ${names(machines.filter(m => off.has(m.id)))}`;
  return <button type="button" className="mfilter" title={`${text}. Waiting still counts every machine. Click to show all machines.`} aria-label={`${text}. Show all machines`} onClick={() => setGroupFilter(allMachines(groupFilter()))}><span>{text}</span> ✕</button>;
}
