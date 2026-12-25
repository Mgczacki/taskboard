// The last changes of settings, by the user and by the controller, each with an Undo button (server/settings-control.ts).
import { useEffect, useState } from 'react';

interface Change { id: string; at: string; setting: string; label: string; oldShown: string; newShown: string; by: 'user' | 'controller'; userRequest?: string; undoOf?: string }
const cut = (s: string) => s.length > 120 ? `${s.slice(0, 120)}…` : s;
export function SettingsChanges() {
  const [rows, setRows] = useState<Change[]>([]);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const load = () => fetch('/api/settings/changes').then(r => r.json()).then(r => { if (Array.isArray(r)) setRows(r); }).catch(() => {});
  useEffect(() => { void load(); addEventListener('taskboard:settings', load); return () => removeEventListener('taskboard:settings', load); }, []);
  const undo = async (c: Change) => {
    setBusy(true); setErr('');
    try {
      const r = await fetch('/api/settings/undo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ change: c.id }) });
      if (!r.ok) setErr((await r.json()).error);
    } catch (e) { setErr(String((e as Error).message || e)); }
    await load(); setBusy(false);
  };
  if (!rows.length) return null;
  return <section className="set-sec" aria-label="Changes of settings">
    <h3>Changes</h3>
    <p className="sub set-help">Changes by you and by the controller. The controller changes a setting only when you ask for it in its chat. Undo sets the old value again.</p>
    <div className="ctl-box set-card">
      {err && <div className="banner">{err}</div>}
      {rows.slice(0, all ? rows.length : 5).map(c => <div key={c.id} className="sub">
        {new Date(c.at).toLocaleString()} · <b title={c.setting}>{c.label}</b>: {cut(c.oldShown)} → {cut(c.newShown)} · by {c.by === 'user' ? 'you' : 'the controller'}{c.undoOf ? ' (undo)' : ''}
        {c.userRequest && <> · your message: “{cut(c.userRequest)}”</>} <button className="btn ghost" disabled={busy} onClick={() => void undo(c)}>Undo</button>
      </div>)}
      {rows.length > 5 && <div><button className="btn ghost" onClick={() => setAll(a => !a)}>{all ? 'Show fewer' : `Show all ${rows.length}`}</button></div>}
    </div>
  </section>;
}
