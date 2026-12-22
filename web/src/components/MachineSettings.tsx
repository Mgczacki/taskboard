// Settings > Machines (server/tailnet.ts, /api/machine-links): publish this machine on the tailnet, see which paired
// machines reach each other, and close pages of other machines that are open here (server/peer-pages.ts).
import { useEffect, useState } from 'react';
import { SettingItem } from './SettingsLayout';

interface Tailnet { found: boolean; online: boolean; name?: string; urls: string[]; taken?: string; funnel?: boolean; error?: string }
interface MachineLink { id: string; name: string; url: string; online: boolean; error?: string; paired?: boolean; reachesYou?: boolean; problem?: string }
interface Page { id: string; machineName: string; name: string; port: number; remotePort: number }

async function call<T>(method: string, path: string): Promise<T> {
  const r = await fetch(path, { method, headers: method === 'GET' ? undefined : { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data as T;
}

export function MachineSettings() {
  const [net, setNet] = useState<Tailnet | null>(null), [links, setLinks] = useState<MachineLink[] | null>(null), [pages, setPages] = useState<Page[]>([]);
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const load = () => Promise.all([call<Tailnet>('GET', '/api/tailnet').then(setNet), call<MachineLink[]>('GET', '/api/machine-links').then(setLinks), call<Page[]>('GET', '/api/machine-pages').then(setPages)]).catch(e => setErr((e as Error).message));
  useEffect(() => { void load(); }, []);
  const run = async (f: () => Promise<unknown>) => { setBusy(true); setErr(''); try { await f(); await load(); } catch (e) { setErr((e as Error).message); } setBusy(false); };
  return <>
    {err && <div className="banner" role="alert">{err}</div>}
    <SettingItem id="tailnetPublish">
      <div className="opt">Publish this machine on my tailnet</div>
      {!net ? <div className="sub">Reading Tailscale…</div> : <>
        {net.urls.length > 0 && <div className="sub">Published at {net.urls.map(u => <code key={u}>{u} </code>)}. Paired machines use this address. It answers no other device.</div>}
        {net.funnel && <div className="banner stopped">Tailscale Funnel is on for this address, so it is on the public internet. Taskboard refuses those requests. Turn Funnel off with <code>tailscale funnel reset</code>.</div>}
        {net.error && <div className="sub">{net.error}</div>}
        {!net.urls.length && <button className="btn primary" style={{ alignSelf: 'flex-start' }} disabled={busy || !net.found || !net.online} onClick={() => void run(() => call('POST', '/api/tailnet/publish'))}>Publish for paired machines</button>}
        <div className="sub">The button runs <code>tailscale serve</code>. Then add this machine on the other one with ＋ next to Machines: this address, and the text of <code>~/.taskboard/token</code> on this machine.</div>
      </>}
    </SettingItem>
    <SettingItem id="machineLinks">
      <div className="opt">Connection to each paired machine</div>
      {links && !links.length && <div className="sub">No machine is paired. Add one with ＋ next to Machines.</div>}
      {links?.map(m => <div key={m.id} className="sub"><b>{m.name}</b> {m.url}<br />
        {!m.online ? `This machine does not reach it: ${m.error || 'no answer yet'}.`
          : !m.paired ? `This machine reaches it, but cannot send files or open pages there. ${m.problem || ''}`
          : m.reachesYou ? 'Both machines reach each other.' : `This machine can send files and open pages there. ${m.name} does not reach this machine${m.problem ? `: ${m.problem}` : ''}.`}</div>)}
      <button className="btn" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => void run(async () => {})}>Check again</button>
    </SettingItem>
    <SettingItem id="machinePages">
      <div className="opt">Pages of other machines that are open here</div>
      {!pages.length && <div className="sub">No page is open. A 127.0.0.1 link of a task on another machine opens one. It closes after 30 minutes without use.</div>}
      {pages.map(p => <div key={p.id} className="sub">{p.name} on {p.machineName}, port {p.remotePort}, here at <a href={`http://127.0.0.1:${p.port}`} target="_blank" rel="noreferrer">127.0.0.1:{p.port}</a> <button className="btn" disabled={busy} onClick={() => void run(() => call('DELETE', `/api/machine-pages/${p.id}`))}>Close</button></div>)}
    </SettingItem>
  </>;
}
