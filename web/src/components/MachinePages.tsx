// Settings > Machine link: the pages of other machines that are open here (server/peer-pages.ts), with a button to close each.
import { useEffect, useState } from 'react';
import { SettingItem } from './SettingsLayout';

interface Page { id: string; machineName: string; name: string; port: number; remotePort: number }

export function MachinePages() {
  const [pages, setPages] = useState<Page[]>([]), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const call = async (method: string, path = '') => {
    const r = await fetch('/api/machine-pages' + path, { method }), data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  };
  const load = () => call('GET').then(setPages, e => setErr((e as Error).message));
  useEffect(() => { void load(); }, []);
  const close = async (id: string) => { setBusy(true); setErr(''); try { await call('DELETE', `/${id}`); } catch (e) { setErr((e as Error).message); } await load(); setBusy(false); };
  return <SettingItem id="machinePages">
    <h4 className="set-h">Pages of other machines that are open here</h4>
    {!pages.length && <div className="sub">No page is open. A 127.0.0.1 link of a task on another machine opens one. It closes after 30 minutes without use.</div>}
    {pages.map(p => <div key={p.id} className="sub">{p.name} on {p.machineName}, port {p.remotePort}, here at <a href={`http://127.0.0.1:${p.port}`} target="_blank" rel="noreferrer">127.0.0.1:{p.port}</a> <button className="btn" disabled={busy} onClick={() => void close(p.id)}>Close</button></div>)}
    {err && <div className="banner stopped">{err}</div>}
  </SettingItem>;
}
