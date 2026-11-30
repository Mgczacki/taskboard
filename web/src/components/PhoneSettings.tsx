// Settings > Phone access (server/phone.ts, docs/phone-app-plan.md). Only the dashboard of the Mac reads and changes
// this: a paired phone and an agent get 403. The pairing code shows here and nowhere else (not in a URL, not in a log).
import { useEffect, useState } from 'react';
import { SettingItem } from './SettingsLayout';

interface Device { id: string; name: string; created: string; lastSeen?: string; login?: string; userAgent?: string; push: boolean }
interface PhoneState { settings: { enabled: boolean; port: number; origin: string; requireTailnetLogin: boolean }; status: { listening: boolean; port?: number; error?: string }; devices: Device[]; localPort: number }

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data as T;
}
const when = (s?: string) => s ? new Date(s).toLocaleString() : 'never';

export function PhoneSettings() {
  const [st, setSt] = useState<PhoneState | null>(null);
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const [origin, setOrigin] = useState('');
  const [code, setCode] = useState<{ code: string; expires: string } | null>(null);
  const [left, setLeft] = useState(0);
  const load = () => call<PhoneState>('GET', '/api/phone').then(s => { setSt(s); setOrigin(s.settings.origin); }, e => setErr(e.message));
  useEffect(() => { void load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!code) return;
    const tick = () => { const ms = Date.parse(code.expires) - Date.now(); if (ms <= 0) setCode(null); setLeft(Math.max(0, Math.ceil(ms / 1000))); };
    tick(); const t = setInterval(tick, 1000); return () => clearInterval(t);
  }, [code]);
  const run = async (f: () => Promise<unknown>) => { setBusy(true); setErr(''); try { await f(); await load(); } catch (e) { setErr((e as Error).message); } setBusy(false); };
  const save = (patch: Partial<PhoneState['settings']>) => run(() => call('PUT', '/api/phone/settings', patch));
  if (!st) return <div className="sub">{err || 'Loading…'}</div>;
  const s = st.settings;
  const serve = `tailscale serve --bg --https=443 http://127.0.0.1:${s.port}`;
  return <>
    <SettingItem id="phoneAccess">
      <label className="opt"><input type="checkbox" disabled={busy} checked={s.enabled} onChange={e => save({ enabled: e.target.checked })} /> Turn on phone access</label>
      <div className="sub">
        Taskboard then listens on <code>127.0.0.1:{s.port}</code> for the phone. It stays on this Mac only, as port {st.localPort} does.
        {s.enabled && (st.status.listening ? <> Listening now.</> : <b> Not listening: {st.status.error || 'starting'}.</b>)}
      </div>
      <ol className="sub">
        <li>Install Tailscale on this Mac and on the phone, and sign in to the same tailnet.</li>
        <li>On this Mac, run <code>{serve}</code> in a terminal. Do not use <code>tailscale funnel</code>: it publishes the port on the internet.</li>
        <li>Run <code>tailscale serve status</code>. It shows the phone address, for example <code>https://mac.your-tailnet.ts.net</code>.</li>
        <li>Optional: in the Tailscale access rules, let only your own devices reach this Mac.</li>
        <li>Open the phone address in Chrome on the phone, and type a pairing code from below.</li>
      </ol>
      <label className="opt" htmlFor="phone-origin">Phone address <input id="phone-origin" type="text" value={origin} onChange={e => setOrigin(e.target.value)} placeholder="https://mac.your-tailnet.ts.net" style={{ width: 300 }} /></label>
      <button className="btn" style={{ alignSelf: 'flex-start' }} disabled={busy || origin === s.origin} onClick={() => save({ origin })}>Save the address</button>
      <div className="sub">Taskboard accepts the phone page only from this address. Empty: the address that the request names.</div>
      <label className="opt" title="tailscale serve adds the Tailscale-User-Login header. Tailscale Funnel does not."><input type="checkbox" disabled={busy} checked={s.requireTailnetLogin} onChange={e => save({ requireTailnetLogin: e.target.checked })} /> Accept only requests from a tailnet user (refuses Tailscale Funnel)</label>
      <label className="opt" htmlFor="phone-port">Port for the phone <input id="phone-port" type="number" min="1024" max="65535" disabled={busy} defaultValue={s.port} onBlur={e => { const p = Number(e.target.value); if (p && p !== s.port) void save({ port: p }); }} style={{ width: 90 }} /></label>
    </SettingItem>
    <SettingItem id="phonePair">
      <button className="btn primary" style={{ alignSelf: 'flex-start' }} disabled={busy || !s.enabled} onClick={() => run(async () => setCode(await call('POST', '/api/phone/code', {})))}>Make a pairing code</button>
      {code && <div className="banner" role="status" style={{ marginTop: 8 }}>
        <div style={{ font: '600 26px var(--mono)', letterSpacing: '.12em' }}>{code.code.slice(0, 4)}-{code.code.slice(4)}</div>
        <div className="sub">Type this code on the phone. It works one time, and ends in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}. Five wrong entries end it. A new code ends this one.</div>
      </div>}
      {!s.enabled && <div className="sub">Turn on phone access first.</div>}
    </SettingItem>
    <SettingItem id="phoneDevices">
      <h4 className="set-h">Paired phones</h4>
      {!st.devices.length ? <div className="sub">No phone is paired.</div> : <table className="keys"><tbody>
        {st.devices.map(d => <tr key={d.id}>
          <td><b>{d.name}</b><div className="sub">{d.login || 'no tailnet login'} · paired {when(d.created)} · last used {when(d.lastSeen)} · notifications {d.push ? 'on' : 'off'}</div></td>
          <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
            {d.push && <button className="btn" disabled={busy} onClick={() => run(async () => { const r = await call<{ result: string }>('POST', '/api/phone/push/test', { device: d.id }); setErr(r.result === 'sent' ? '' : r.result); })}>Test</button>}
            <button className="btn" disabled={busy} onClick={() => { if (confirm(`Revoke ${d.name}? It loses access at once.`)) void run(() => call('DELETE', `/api/phone/devices/${encodeURIComponent(d.id)}`)); }}>Revoke</button>
          </td>
        </tr>)}
      </tbody></table>}
    </SettingItem>
    {err && <div className="banner stopped">{err}</div>}
  </>;
}
