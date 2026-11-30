// The pairing screen of a phone that is not paired (server/phone.ts pair). The user makes the code on the Mac in
// Settings > Phone access and types it here. The code is never in the address. The server answers with an HttpOnly
// cookie, so this page never sees the device secret.
import { useState } from 'react';
import { defaultName, pair } from '../pwa';

export function PairScreen() {
  const [code, setCode] = useState(''), [name, setName] = useState(() => defaultName()), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const ok = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { await pair(code, name); location.replace('/'); } catch (x) { setErr((x as Error).message); setBusy(false); }
  };
  return <div className="ph-pair">
    <form className="ph-card" onSubmit={ok}>
      <h1>Pair this phone with Taskboard</h1>
      <ol>
        <li>On the Mac, open Taskboard and go to <b>Settings › Phone access</b>.</li>
        <li>Select <b>Make a pairing code</b>. The code is valid for 5 minutes and for one phone.</li>
        <li>Type the code here.</li>
      </ol>
      <label>Pairing code<input value={code} onChange={e => setCode(e.target.value.toUpperCase())} autoComplete="one-time-code" autoCapitalize="characters" autoCorrect="off" spellCheck={false} inputMode="text" maxLength={12} placeholder="ABCD-EFGH" autoFocus /></label>
      <label>Name of this phone<input className="ph-name" value={name} onChange={e => setName(e.target.value)} maxLength={60} /></label>
      {err && <div className="ph-err" role="alert">{err}</div>}
      <button className="btn primary" disabled={busy || code.replace(/[^A-Za-z0-9]/g, '').length < 8}>{busy ? 'Pairing…' : 'Pair'}</button>
      <p className="ph-note">You can revoke this phone at any time in Settings › Phone access on the Mac.</p>
    </form>
  </div>;
}
