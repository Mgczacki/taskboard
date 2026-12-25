// The machine link over Tailscale (server/machine-link.ts), with two real servers and a fake `tailscale` program.
// Both servers use 127.0.0.1 as their Tailscale address, with their own link ports. Each fake program says that the
// device at 127.0.0.1 is the other machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const port = () => new Promise<number>(done => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => done(p)); }); });
async function until<T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 250; i++) { try { const v = await read(); if (v) return v; } catch { /* not ready */ } await delay(100); }
  throw new Error(`Timed out: ${what}`);
}
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const d = JSON.parse(fs.readFileSync(process.env.TB_FAKE_TAILSCALE, 'utf8'));
const [cmd, , ip] = process.argv.slice(2);
if (cmd === 'status') { process.stdout.write(JSON.stringify(d.status)); process.exit(0); }
if (cmd === 'whois' && d.whois[ip]) { process.stdout.write(JSON.stringify(d.whois[ip])); process.exit(0); }
process.stderr.write('no match'); process.exit(1);
`;

test('two machines pair over Tailscale with a code and reach each other with the key of the pair', { timeout: 180000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-link-')));
  type Name = 'a' | 'b';
  const other = (n: Name): Name => n === 'a' ? 'b' : 'a';
  const ports = { a: await port(), b: await port() }, link = { a: await port(), b: await port() };
  const token = { a: 'a'.repeat(48), b: 'b'.repeat(48) }, identity = (n: Name) => `${n.repeat(8)}-1111-4111-8111-111111111111`;
  const url = (n: Name) => `http://127.0.0.1:${ports[n]}`, linkUrl = (n: Name) => `http://127.0.0.1:${link[n]}`;
  const bin = join(root, 'tailscale'); writeFileSync(bin, FAKE); chmodSync(bin, 0o755);
  const node = (n: Name, extra: Record<string, unknown> = {}) => ({ ID: `n${n.toUpperCase()}`, HostName: `host-${n}`, DNSName: `host-${n}.tail.ts.net.`, UserID: 1, TailscaleIPs: ['127.0.0.1'], Online: true, OS: 'macOS', ...extra });
  // what the fake program of machine n answers: n itself, the other machine as a peer, and the other machine at 127.0.0.1
  const fake = (n: Name, peer: Record<string, unknown> = {}, who: Record<string, unknown> = {}) => writeFileSync(join(root, `${n}.json`), JSON.stringify({
    status: { BackendState: 'Running', Self: node(n), Peer: { k: node(other(n), peer), phone: { ...node(other(n)), ID: 'nP', HostName: 'phone', OS: 'android', TailscaleIPs: ['127.0.0.7'] } } },
    whois: { '127.0.0.1': { Node: { StableID: `n${other(n).toUpperCase()}`, Name: `host-${other(n)}.tail.ts.net.`, ...who }, UserProfile: { ID: 1 } } },
  }));
  const children: Partial<Record<Name, ChildProcess>> = {};
  const start = (n: Name) => {
    const c = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: resolve('.'), stdio: 'ignore',
      env: { ...process.env, TASKBOARD_PORT: String(ports[n]), TASKBOARD_DIR: join(root, n, 'state'), TASKBOARD_VAULT: join(root, n, 'vault'), TASKBOARD_TMUX_SOCKET: `tb-link-${ports[n]}`,
        TASKBOARD_TAILSCALE: bin, TB_FAKE_TAILSCALE: join(root, `${n}.json`), TASKBOARD_TAILSCALE_CACHE_MS: '0' } });
    children[n] = c; return c;
  };
  for (const n of ['a', 'b'] as Name[]) {
    const state = join(root, n, 'state'); mkdirSync(state, { recursive: true }); mkdirSync(join(root, n, 'vault', 'tasks', 'fix-1', 'outbox'), { recursive: true });
    writeFileSync(join(state, 'token'), token[n]); writeFileSync(join(state, 'machine-id'), identity(n));
    writeFileSync(join(state, 'machine.json'), JSON.stringify({ name: `host-${n}`, controller: { autostart: false } }));
    const now = new Date().toISOString();
    writeFileSync(join(root, n, 'vault', 'tasks', 'fix-1.md'), `---\nid: fix-1\nnum: 1\ntitle: Fix on ${n}\nagent: claude\nstatus: parked\ncwd: ${root}\nfolder: ${root}\nsession: fix-1\ncreated: '${now}'\nupdated: '${now}'\nstatusAt: '${now}'\ndesc: test\n---\n`);
    writeFileSync(join(root, n, 'vault', 'tasks', 'fix-1', 'outbox', 'plan.md'), `# plan ${n}`);
    fake(n);
  }
  const dash = (n: Name) => ({ origin: url(n), 'content-type': 'application/json' });
  const send = async (n: Name, method: string, path: string, body?: unknown, headers: Record<string, string> = dash(n)) => {
    const r = await fetch(url(n) + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let data: any; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  };
  const linkStatus = async (n: Name) => (await send(n, 'GET', '/api/link')).data;
  const online = (n: Name, want = true) => until(async () => (await send(n, 'GET', '/api/machines')).data.some((m: any) => !m.local && m.online === want), `${n} sees the other machine ${want ? 'online' : 'offline'}`);
  const stored = (n: Name) => JSON.parse(readFileSync(join(root, n, 'state', 'machines.json'), 'utf8'));
  try {
    start('a'); start('b');
    await until(async () => (await send('a', 'GET', '/api/link')).status === 200 && (await send('b', 'GET', '/api/link')).status === 200, 'both servers answer');

    // off by default: no link port
    assert.equal((await linkStatus('a')).settings.enabled, false);
    await assert.rejects(fetch(linkUrl('a') + '/api/info'));
    // only the dashboard turns it on, and the port is not the Taskboard port
    assert.equal((await send('a', 'PUT', '/api/link/settings', { enabled: true }, { 'content-type': 'application/json', 'x-taskboard-token': token.a })).status, 403);
    assert.equal((await send('a', 'PUT', '/api/link/settings', { port: ports.a })).status, 400);
    for (const n of ['a', 'b'] as Name[]) assert.equal((await send(n, 'PUT', '/api/link/settings', { enabled: true, port: link[n] })).status, 200);
    const st = await linkStatus('a');
    assert.deepEqual(st.status.listening, ['127.0.0.1']); assert.equal(st.tailscale.running, true); assert.equal(st.tailscale.dns, 'host-a.tail.ts.net');

    // before pairing: a request without the link signature, with a browser origin, or with the main token is refused
    assert.equal((await fetch(linkUrl('a') + '/api/info')).status, 401);
    assert.equal((await fetch(linkUrl('a') + '/api/info', { headers: { 'x-taskboard-token': token.a } })).status, 401);
    assert.equal((await fetch(linkUrl('a') + '/api/info', { headers: { origin: 'http://evil.test' } })).status, 403);

    // the devices list shows the other machine and not the phone
    const devices = (await send('b', 'GET', '/api/link/devices')).data.devices;
    assert.deepEqual(devices.map((d: any) => d.id), ['nA']);

    // pairing: no code, a wrong code, then the code that A shows
    assert.match((await send('b', 'POST', '/api/link/pair', { device: 'nA', code: 'XXXXXXXX', port: link.a })).data.error, /No pairing code/);
    const code = (await send('a', 'POST', '/api/link/code')).data.code;
    assert.match(code, /^[A-Z2-9]{8}$/);
    assert.equal((await send('a', 'POST', '/api/link/code', {}, { 'content-type': 'application/json', 'x-taskboard-token': token.a })).status, 403);
    assert.match((await send('b', 'POST', '/api/link/pair', { device: 'nA', code: 'XXXXXXXX', port: link.a })).data.error, /Wrong code/);
    const paired = await send('b', 'POST', '/api/link/pair', { device: 'nA', code: code.toLowerCase(), port: link.a });
    assert.equal(paired.status, 200, JSON.stringify(paired.data));
    assert.equal(paired.data.name, 'host-a');
    // a code works once
    assert.match((await send('b', 'POST', '/api/link/pair', { device: 'nA', code, port: link.a })).data.error, /No pairing code/);

    // both store the same key of the pair and no token of the other machine
    const [onA] = stored('a'), [onB] = stored('b');
    assert.equal(onA.identity, identity('b')); assert.equal(onB.identity, identity('a'));
    assert.match(onA.link.key, /^[a-f0-9]{64}$/); assert.equal(onA.link.key, onB.link.key);
    assert.equal(onA.link.device, 'nB'); assert.equal(onB.link.device, 'nA'); assert.equal(onB.link.port, link.a);
    for (const n of ['a', 'b'] as Name[]) assert.ok(!readFileSync(join(root, n, 'state', 'machines.json'), 'utf8').includes(token[other(n)]));

    // each sees the other online, with its tasks
    await online('a'); await online('b');
    await until(async () => (await send('b', 'GET', '/api/tasks')).data.some((t: any) => t.id === 'host-a~fix-1'), 'b lists the task of a');

    // a document goes to the other machine, signed with the key of the pair (transfer.ts peer)
    const there = await send('b', 'POST', '/api/docs/send', { from: 'fix-1', name: 'plan.md', to: 'host-a~fix-1' });
    assert.equal(there.status, 200, JSON.stringify(there.data));
    assert.equal(readFileSync(join(root, 'a', 'vault', 'tasks', 'fix-1', 'inbox', 'plan.md'), 'utf8'), '# plan b');
    const back = await send('b', 'POST', '/api/docs/send', { from: 'host-a~fix-1', name: 'plan.md', to: 'fix-1' });
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.equal(readFileSync(join(root, 'b', 'vault', 'tasks', 'fix-1', 'inbox', 'plan.md'), 'utf8'), '# plan a');

    // a card of A shows on B, and a click on the dashboard of B answers it over the link (peer-cards.ts)
    const reading = realpathSync(mkdtempSync(join(tmpdir(), 'tb-link-reading-')));
    const task = { 'content-type': 'application/json', 'x-taskboard-token': token.a, 'x-tb-actor': 'fix-1', 'x-tb-task-token': readFileSync(join(root, 'a', 'state', 'task-tokens', 'fix-1'), 'utf8').trim() };
    const asked = await send('a', 'POST', '/api/scope/request', { kind: 'read', path: reading, reason: 'Read the notes' }, task);
    assert.ok(asked.data.approval?.id, JSON.stringify(asked.data));
    const card = await until(async () => (await send('b', 'GET', '/api/approvals')).data.find((x: any) => x.id === `host-a~${asked.data.approval.id}`), 'b shows the card of a');
    const approved = await send('b', 'POST', `/api/approvals/${card.id}/approve`, { seen: { card: asked.data.approval.id, version: card.seen } });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.equal((await send('a', 'GET', `/api/approvals/${asked.data.approval.id}`)).data.state, 'approved');
    rmSync(reading, { recursive: true });

    // a signed request by hand: right, old, wrong key, and a route that stays closed
    const key = onA.link.key;
    const signed = (method: string, path: string, at = Date.now(), k = key) => ({ 'x-taskboard-link': `${identity('b')}.${at}.${createHmac('sha256', k).update(`${method} ${path}\n${at}`).digest('hex')}` });
    assert.equal((await fetch(linkUrl('a') + '/api/info', { headers: signed('GET', '/api/info') })).status, 200);
    assert.equal((await fetch(linkUrl('a') + '/api/info', { headers: signed('GET', '/api/info', Date.now() - 300_000) })).status, 401);
    assert.equal((await fetch(linkUrl('a') + '/api/info', { headers: signed('GET', '/api/info', Date.now(), 'f'.repeat(64)) })).status, 401);
    assert.equal((await fetch(linkUrl('a') + '/api/tasks', { headers: signed('GET', '/api/info') })).status, 401);
    assert.equal((await fetch(linkUrl('a') + '/api/link', { headers: signed('GET', '/api/link') })).status, 403);
    assert.equal((await fetch(linkUrl('a') + '/api/hooks/bell', { method: 'POST', headers: signed('POST', '/api/hooks/bell') })).status, 403);
    // a WebSocket over the link
    const ws = new WebSocket(linkUrl('a').replace('http', 'ws') + '/ws/events', { headers: signed('GET', '/ws/events') });
    const first = await new Promise<string>((ok, fail) => { ws.once('message', d => ok(d.toString())); ws.once('error', fail); });
    assert.match(first, /"type":"hello"/); ws.close();

    // the device of A was added to the tailnet again: new ID, new address, same DNS name. B finds it by name and A
    // follows B's new device, because the key proves the machine.
    fake('b', { ID: 'nA2' }); fake('a', {}, { StableID: 'nB2' });
    const seen = Date.now();
    await until(async () => { const m = (await send('b', 'GET', '/api/machines')).data.find((x: any) => !x.local); return m?.online && Date.parse(m.lastSeen) > seen; }, 'b reaches a with its new device ID');
    await until(async () => stored('a')[0].link.device === 'nB2', 'a follows the new device of b');

    // another Tailscale user is refused, even with a valid signature
    writeFileSync(join(root, 'a.json'), readFileSync(join(root, 'a.json'), 'utf8').replace('"UserProfile":{"ID":1}', '"UserProfile":{"ID":2}'));
    assert.equal((await fetch(linkUrl('a') + '/api/info', { headers: signed('GET', '/api/info') })).status, 403);
    await online('b', false);
    fake('a');
    await online('b');

    // the link off: the port closes
    assert.equal((await send('a', 'PUT', '/api/link/settings', { enabled: false })).status, 200);
    await assert.rejects(fetch(linkUrl('a') + '/api/info'));
    await online('b', false);
    assert.ok(!existsSync(join(root, 'a', 'state', 'peer-outbox')) || readdirSync(join(root, 'a', 'state', 'peer-outbox')).length === 0);
  } finally {
    const all = Object.values(children) as ChildProcess[];
    for (const c of all) c.kill();
    await Promise.all(all.map(c => c.exitCode !== null || c.signalCode ? 0 : new Promise(r => c.on('exit', r))));
    rmSync(root, { recursive: true, force: true });
  }
});
