import { useEffect, useState } from 'react';
import { api, useStore, type Group } from '../api';

export function PeerManagement() {
  const { machines } = useStore();
  const [selected, setSelected] = useState('');
  const peers = machines.filter(machine => !machine.local);
  if (!peers.length) return null;

  return <div className="ctl-box">
    <label className="opt">Manage a paired machine
      <select className="acct-sel" value={selected} onChange={event => setSelected(event.target.value)}>
        <option value="">Choose a machine</option>
        {peers.map(peer => <option key={peer.id} value={peer.id}>{peer.name}</option>)}
      </select>
    </label>
    {peers.some(peer => peer.id === selected) && <PeerSettings key={selected} machine={selected} />}
  </div>;
}

function PeerSettings({ machine }: { machine: string }) {
  const { tasks } = useStore();
  const [name, setName] = useState('');
  const [savedName, setSavedName] = useState('');
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupName, setGroupName] = useState('');
  const [deleted, setDeleted] = useState<Group | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const peerTasks = tasks.filter(task => task.machine?.id === machine && task.role !== 'controller');

  useEffect(() => {
    let active = true;
    Promise.all([api.machineInfo(machine), api.machineGroups(machine)]).then(([info, nextGroups]) => {
      if (!active) return;
      setName(info.machine);
      setSavedName(info.machine);
      setGroups(nextGroups);
      setLoaded(true);
    }).catch(error => { if (active) setError(error.message); });
    return () => { active = false; };
  }, [machine]);

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setError('');
    setNotice('');
    try { setNotice(await action()); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  return <>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {loaded && <>
      <form onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          const info = await api.updateMachineName(machine, name.trim());
          setSavedName(info.machine);
          setName(info.machine);
          return 'Machine name saved.';
        });
      }}>
        <label className="opt">Machine name <input required value={name} onChange={event => setName(event.target.value)} /></label>
        <button className="btn" disabled={busy || !name.trim() || name.trim() === savedName}>Save name</button>
      </form>
      <h3>Groups on {savedName}</h3>
      <form onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          const group = await api.createMachineGroup(machine, groupName.trim());
          setGroups(current => [...current, group]);
          setGroupName('');
          return 'Group created.';
        });
      }}>
        <label className="opt">New group name <input required value={groupName} onChange={event => setGroupName(event.target.value)} /></label>
        <button className="btn" disabled={busy || !groupName.trim()}>Create group</button>
      </form>
      {deleted && <button className="btn" disabled={busy} onClick={() => void run(async () => {
        await api.restoreMachineGroup(machine, deleted);
        setDeleted(null);
        setGroups(await api.machineGroups(machine));
        return 'Group restored.';
      })}>Undo removal of {deleted.name}</button>}
      {groups.map((group, index) => <PeerGroup key={group.id} group={group} busy={busy}
        groupIndex={index} groups={groups}
        tasks={peerTasks.map(task => ({ id: task.id.slice(machine.length + 1), title: task.title }))}
        order={delta => run(async () => {
          const ids = groups.map(item => item.id);
          [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
          setGroups(await api.orderMachineGroups(machine, ids));
          return 'Group order saved.';
        })}
        save={(name, color, tasks) => run(async () => {
          const updated = await api.updateMachineGroup(machine, group.id, { name, color, tasks });
          setGroups(current => current.map(item => item.id === group.id ? updated : item));
          return 'Group saved.';
        })}
        move={(task, to) => run(async () => {
          const updated = await api.moveMachineGroupTask(machine, task, group.id, to);
          setGroups(current => current.map(item => updated.find(changed => changed.id === item.id) ?? item));
          return 'Task moved.';
        })}
        remove={() => run(async () => {
          setDeleted(await api.deleteMachineGroup(machine, group.id));
          setGroups(current => current.filter(item => item.id !== group.id));
          return 'Group removed.';
        })} />)}
    </>}
  </>;
}

function PeerGroup({ group, groups, groupIndex, tasks, busy, order, save, move, remove }: {
  group: Group;
  groups: Group[];
  groupIndex: number;
  tasks: { id: string; title: string }[];
  busy: boolean;
  order: (delta: -1 | 1) => Promise<void>;
  save: (name: string, color: string, tasks: string[]) => Promise<void>;
  move: (task: string, to: string) => Promise<void>;
  remove: () => Promise<void>;
}) {
  const [name, setName] = useState(group.name);
  const [color, setColor] = useState(group.color);
  const [members, setMembers] = useState(group.tasks);
  const [moveTask, setMoveTask] = useState('');
  const [destination, setDestination] = useState('');
  useEffect(() => { setMembers(group.tasks); }, [group.tasks]);
  const title = (id: string) => tasks.find(task => task.id === id)?.title ?? id;

  function orderMember(index: number, delta: -1 | 1) {
    const next = [...members];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    setMembers(next);
  }

  return <form onSubmit={event => { event.preventDefault(); void save(name.trim(), color, members); }}>
    <label className="opt">Group name <input required value={name} onChange={event => setName(event.target.value)} /></label>
    <label className="opt">Group color <input type="color" value={color} onChange={event => setColor(event.target.value)} /></label>
    <button className="btn" type="button" disabled={busy || groupIndex === 0} onClick={() => void order(-1)}>Move group up</button>
    <button className="btn" type="button" disabled={busy || groupIndex === groups.length - 1} onClick={() => void order(1)}>Move group down</button>
    <details>
      <summary>Group tasks</summary>
      {tasks.map(task => <label className="opt" key={task.id}>
        <input type="checkbox" checked={members.includes(task.id)} onChange={event => {
          const checked = event.target.checked;
          setMembers(current => checked ? [...current, task.id] : current.filter(id => id !== task.id));
        }} /> {task.title}
      </label>)}
      {members.length > 1 && <ol>
        {members.map((id, index) => <li key={id}>{title(id)}
          <button className="btn" type="button" disabled={index === 0} onClick={() => orderMember(index, -1)}>Move up</button>
          <button className="btn" type="button" disabled={index === members.length - 1} onClick={() => orderMember(index, 1)}>Move down</button>
        </li>)}
      </ol>}
      {groups.length > 1 && group.tasks.length > 0 && <>
        <label className="opt">Task to move
          <select className="acct-sel" value={moveTask} onChange={event => setMoveTask(event.target.value)}>
            <option value="">Choose a task</option>
            {group.tasks.map(id => <option key={id} value={id}>{title(id)}</option>)}
          </select>
        </label>
        <label className="opt">Destination group
          <select className="acct-sel" value={destination} onChange={event => setDestination(event.target.value)}>
            <option value="">Choose a group</option>
            {groups.filter(item => item.id !== group.id).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <button className="btn" type="button" disabled={busy || !group.tasks.includes(moveTask) || !groups.some(item => item.id === destination)}
          onClick={() => void move(moveTask, destination)}>Move task</button>
      </>}
    </details>
    <button className="btn" disabled={busy || !name.trim()}>Save group</button>
    <button className="btn" type="button" disabled={busy} onClick={() => {
      if (window.confirm('Remove group "' + group.name + '" from the paired machine?')) void remove();
    }}>Remove group</button>
  </form>;
}
