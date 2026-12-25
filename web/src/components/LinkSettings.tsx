// Settings > Machine link (server/machine-link.ts). Two Taskboards of one Tailscale user link with a code: one machine
// shows the code, the other chooses that machine from its tailnet devices and types the code. Only the dashboard of this
// machine reads and changes this: a paired machine and an agent get 403.
import { useEffect, useState } from 'react';
import { SettingItem } from './SettingsLayout';

interface LinkState {
  settings: { enabled: boolean; port: number };
  status: { listening: string[]; port: number; error?: string };
  tailscale: { installed: boolean; running: boolean; error?: string; name?: string; dns?: string; addresses: string[] };
  machines: { id: string; name: string; dns: string; port: number; online: boolean; error?: string }[];
}
interface Device { id: string; name: string; dns: string; online: boolean; os?: string; paired: boolean }

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data as T;
}

export function LinkSettings() {
  const [st, setSt] = useState<LinkState | null>(null);
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false), [note, setNote] = useState('');
  const [code, setCode] = useState<{ code: string; expires: string } | null>(null);
  const [left, setLeft] = useState(0);
  const [devices, setDevices] = useState<Device[]>([]);
  const [device, setDevice] = useState(''), [typed, setTyped] = useState(''), [port, setPort] = useState('4318');
  const load = () => call<LinkState>('GET', '/api/link').then(setSt, e => setErr(e.message));
  const loadDevices = () => call<{ devices: Device[] }>('GET', '/api/link/devices').then(d => setDevices(d.devices), () => setDevices([]));
  useEffect(() => { void load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, []);
  useEffect(() => { if (st?.settings.enabled) void loadDevices(); }, [st?.settings.enabled]);
  useEffect(() => {
    if (!code) return;
    const tick = () => { const ms = Date.parse(code.expires) - Date.now(); if (ms <= 0) setCode(null); setLeft(Math.max(0, Math.ceil(ms / 1000))); };
    tick(); const t = setInterval(tick, 1000); return () => clearInterval(t);
  }, [code]);
  const run = async (f: () => Promise<unknown>) => { setBusy(true); setErr(''); setNote(''); try { await f(); await load(); } catch (e) { setErr((e as Error).message); } setBusy(false); };
  const save = (patch: Partial<LinkState['settings']>) => run(() => call('PUT', '/api/link/settings', patch));
  if (!st) return <div className="sub">{err || 'Loading…'}</div>;
  const s = st.settings, ts = st.tailscale, on = s.enabled && st.status.listening.length > 0;
  return <>
    <SettingItem id="linkOn">
      <label className="opt"><input type="checkbox" disabled={busy} checked={s.enabled} onChange={e => save({ enabled: e.target.checked })} /> Link machines over Tailscale</label>
      <div className="sub">
        {!ts.installed ? <b>Tailscale is not installed on this machine.</b>
          : !ts.running ? <b>Tailscale is not running{ts.error ? `: ${ts.error}` : ''}.</b>
          : <>This machine is <code>{ts.dns}</code> on your tailnet.</>}
        {' '}Taskboard opens port {s.port} only on the Tailscale addresses of this machine, never on Wi-Fi or Ethernet. Only devices of your own Tailscale user can connect, and only machines paired with a code can use it.
        {s.enabled && (on ? <> Listening on {st.status.listening.join(', ')}.</> : <b> Not listening: {st.status.error || 'starting'}.</b>)}
      </div>
      <label className="opt" htmlFor="link-port">Link port <input id="link-port" type="number" min="1024" max="65535" disabled={busy} defaultValue={s.port} onBlur={e => { const p = Number(e.target.value); if (p && p !== s.port) void save({ port: p }); }} style={{ width: 90 }} /></label>
    </SettingItem>
    <SettingItem id="linkPair">
      <h4 className="set-h">Pair a machine</h4>
      <div className="sub">Pair two machines: make a code on one machine, then choose that machine and type the code on the other. Turn on the link on both first.</div>
      <button className="btn" style={{ alignSelf: 'flex-start' }} disabled={busy || !on} onClick={() => run(async () => setCode(await call('POST', '/api/link/code', {})))}>Make a pairing code</button>
      {code && <div className="banner" role="status" style={{ marginTop: 8 }}>
        <div style={{ font: '600 26px var(--mono)', letterSpacing: '.12em' }}>{code.code.slice(0, 4)}-{code.code.slice(4)}</div>
        <div className="sub">Type this code on the other machine. It works one time, and ends in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}. Five wrong entries end it.</div>
      </div>}
      <label className="opt" htmlFor="link-device">Machine <select id="link-device" disabled={busy || !on} value={device} onChange={e => setDevice(e.target.value)}>
        <option value="">Choose a device</option>
        {devices.map(d => <option key={d.id} value={d.id}>{d.name} ({d.dns}){d.online ? '' : ', offline'}{d.paired ? ', paired' : ''}</option>)}
      </select> <button className="btn" disabled={busy || !on} onClick={() => void loadDevices()}>Refresh</button></label>
      <label className="opt" htmlFor="link-code">Code <input id="link-code" type="text" disabled={busy || !on} value={typed} onChange={e => setTyped(e.target.value)} placeholder="ABCD-EFGH" style={{ width: 120, fontFamily: 'var(--mono)' }} /></label>
      <label className="opt" htmlFor="link-their-port">Its link port <input id="link-their-port" type="number" min="1024" max="65535" disabled={busy || !on} value={port} onChange={e => setPort(e.target.value)} style={{ width: 90 }} /></label>
      <button className="btn primary" style={{ alignSelf: 'flex-start' }} disabled={busy || !on || !device || !typed.trim()} onClick={() => run(async () => {
        const r = await call<{ name: string }>('POST', '/api/link/pair', { device, code: typed, port: Number(port) });
        setTyped(''); setNote(`Paired with ${r.name}.`); await loadDevices();
      })}>Pair</button>
      {!on && <div className="sub">Turn on the link first.</div>}
      {note && <div className="banner" role="status">{note}</div>}
    </SettingItem>
    <SettingItem id="linkMachines">
      <h4 className="set-h">Linked machines</h4>
      {!st.machines.length ? <div className="sub">No machine is linked.</div> : <table className="keys"><tbody>
        {st.machines.map(m => <tr key={m.id}>
          <td><b>{m.name}</b><div className="sub">{m.dns} · port {m.port} · {m.online ? 'online' : `offline${m.error ? `: ${m.error}` : ''}`}</div></td>
          <td style={{ textAlign: 'right' }}><button className="btn" disabled={busy} onClick={() => { if (confirm(`Remove ${m.name}? Its tasks leave this board. Remove this machine on ${m.name} too.`)) void run(() => call('DELETE', `/api/machines/${encodeURIComponent(m.id)}`)); }}>Remove</button></td>
        </tr>)}
      </tbody></table>}
    </SettingItem>
    {err && <div className="banner stopped">{err}</div>}
  </>;
}
