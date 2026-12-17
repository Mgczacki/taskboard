// Autonomous work for one task (task panel) or one group (group menu): the switch and the user's standing policy.
// The server gives both to the agent (server/autonomy.ts). The setting approves nothing.
import { useState } from 'react';
import { api, useStoreValue, type Task } from '../api';

const HELP = 'The agent gets this policy at each start, after each change and after each compaction. When a turn ends with a question that the policy can cover, Taskboard tells the agent once to continue. This setting approves no card. Production deploys, merges to main, new spending and releases still need you.';
const PLACEHOLDER = 'Say what the agent may do without asking. Example: push stage branches and run the stage test sets.';

function Policy({ text, set, disabled }: { text: string; set: (s: string) => void; disabled: boolean }) {
  return <textarea rows={4} maxLength={3000} value={text} disabled={disabled} placeholder={PLACEHOLDER} aria-label="Standing policy"
    style={{ display: 'block', width: '100%', margin: '6px 0' }} onChange={e => set(e.target.value)} />;
}

export function TaskAutonomy({ t, toast }: { t: Task; toast: (s: string) => void }) {
  const [value, setValue] = useState<'on' | 'off' | 'default'>(t.autonomy || 'default');
  const [policy, setPolicy] = useState(t.autonomyPolicy || '');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try { await api.setTaskAutonomy(t.id, value, policy); toast('Autonomous work saved.'); }
    catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  return <details className="autonomy-settings">
    <summary>Autonomous work {t.autonomyOn ? '(on)' : '(off)'}</summary>
    <div className="sub">{HELP}</div>
    <label>This task <select value={value} disabled={busy} onChange={e => setValue(e.target.value as typeof value)}>
      <option value="default">As its groups</option><option value="on">On</option><option value="off">Off</option></select></label>
    <Policy text={policy} set={setPolicy} disabled={busy} />
    <button className="btn" disabled={busy} onClick={() => void save()}>Save autonomous work</button>
  </details>;
}

export function GroupAutonomy({ group }: { group: string }) {
  const saved = useStoreValue(s => s.groups).find(g => g.id === group)?.autonomy;
  const [on, setOn] = useState(saved?.on || false);
  const [policy, setPolicy] = useState(saved?.policy || '');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const save = async () => {
    setBusy(true); setNote('');
    try { await api.setGroupAutonomy(group, on, policy); setNote('Autonomous work saved.'); }
    catch (e) { setNote((e as Error).message); } finally { setBusy(false); }
  };
  return <details className="autonomy-settings">
    <summary>Autonomous work {saved?.on ? '(on)' : '(off)'}</summary>
    <div className="sub">{HELP}</div>
    <label><input type="checkbox" checked={on} disabled={busy} onChange={e => setOn(e.target.checked)} /> Let the tasks of this group work without asking</label>
    <Policy text={policy} set={setPolicy} disabled={busy} />
    <button className="btn" disabled={busy} onClick={() => void save()}>Save autonomous work</button>
    {note && <div className="sub" role="status">{note}</div>}
  </details>;
}
