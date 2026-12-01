import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
// Phone access (server/phone.ts) on a test Taskboard server with its own port, folders and tmux socket. The phone
// listener stands in for `tailscale serve`: the test sends the Tailscale-User-Login header and an https Origin, as the
// proxy and a phone browser do. Nothing here uses the real Taskboard.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-phone-srv-')));
const tbdir = join(root, 'tbdir'), vault = join(root, 'vault'), work = join(root, 'work');
for (const d of [tbdir, join(vault, 'tasks', 't1'), work]) mkdirSync(d, { recursive: true });
const socket = resources.socket(`tb-phone-${process.pid}`);
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TASK_|TB_|TASKBOARD_)/.test(k))) as NodeJS.ProcessEnv;
writeFileSync(join(vault, 'tasks', 't1.md'), `---\nid: "t1"\nnum: 1\ntitle: "Task 1"\nagent: "codex"\nstatus: "idle"\ncwd: ${JSON.stringify(work)}\nfolder: ${JSON.stringify(work)}\nsession: "task-1"\ncreated: "2026-01-01T00:00:00.000Z"\nupdated: "2026-01-01T00:00:00.000Z"\nstatusAt: "2026-01-01T00:00:00.000Z"\n---\n# Task 1\n`);
const TASK_TOKEN = 'a'.repeat(64);
writeFileSync(join(tbdir, 'task-tokens.json'), JSON.stringify({ t1: TASK_TOKEN }));
writeFileSync(join(tbdir, 'machine.json'), JSON.stringify({ name: 'phone-test', controller: { autostart: false, remoteControl: false } }));

const freePort = () => new Promise<number>(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const a = s.address(); const p = typeof a === 'object' && a ? a.port : 0; s.close(() => resolve(p)); }); });

test('a paired phone counts as the dashboard, and nothing else gets through the phone listener', async () => {
  const port = await freePort(), phonePort = await freePort();
  writeFileSync(join(tbdir, 'phone.json'), JSON.stringify({ settings: { enabled: true, port: phonePort, origin: 'https://mac.tail0000.ts.net', requireTailnetLogin: true }, devices: [] }));
  const base = `http://127.0.0.1:${port}`, pbase = `http://127.0.0.1:${phonePort}`;
  const env = { ...clean, TASKBOARD_PORT: String(port), TASKBOARD_DIR: tbdir, TASKBOARD_VAULT: vault, TASKBOARD_TMUX_SOCKET: socket, TASKBOARD_MACHINE_NAME: 'phone-test' };
  let output = '';
  const child: ChildProcess = resources.child(spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  child.stdout!.on('data', b => { output += b.toString(); }); child.stderr!.on('data', b => { output += b.toString(); });
  try {
    for (let i = 0; ; i++) {
      if (child.exitCode !== null || i > 200) throw new Error(`the test server did not start\n${output}`);
      try { if ((await fetch(base + '/api/info')).ok && (await fetch(pbase + '/api/phone/session', { headers: { 'tailscale-user-login': 'me@example.com' } })).ok) break; } catch { /* starting */ }
      await new Promise(r => setTimeout(r, 100));
    }
    const token = readFileSync(join(tbdir, 'token'), 'utf8').trim();
    const ORIGIN = 'https://mac.tail0000.ts.net';
    const ts = { 'tailscale-user-login': 'me@example.com' };
    const phoneReq = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
      const r = await fetch(pbase + path, { method: init.method || (init.body !== undefined ? 'POST' : 'GET'), headers: { ...ts, ...(init.body !== undefined ? { 'content-type': 'application/json', origin: ORIGIN } : {}), ...init.headers }, body: init.body !== undefined ? JSON.stringify(init.body) : undefined });
      return { status: r.status, data: await r.json().catch(() => ({})), cookie: r.headers.get('set-cookie') };
    };
    const local = async (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', origin: base, ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
      return { status: r.status, data: await r.json().catch(() => ({})) };
    };

    // ---------- 1. without the tailnet header, without a cookie, and the agent routes ----------
    assert.equal((await fetch(pbase + '/api/phone/session')).status, 403, 'no Tailscale-User-Login: not through tailscale serve');
    assert.equal((await phoneReq('/api/phone/session')).data.paired, false);
    assert.equal((await phoneReq('/api/tasks')).status, 401, 'data needs a paired phone');
    assert.equal((await phoneReq('/api/approvals')).status, 401);
    assert.equal((await phoneReq('/api/tasks', { headers: { 'x-taskboard-token': token } })).status, 401, 'the server token does not open the phone listener');
    assert.equal((await phoneReq('/api/hooks/claude', { body: { taskId: 't1' }, headers: { 'x-taskboard-token': token } })).status, 403, 'hooks are for agents on the Mac');
    assert.equal((await phoneReq('/api/phone/code', { body: {} })).status, 401, 'an unpaired phone cannot make a pairing code');
    assert.equal((await local('/api/phone')).data.status.listening, true);
    // a same-origin GET from the dashboard page has no Origin header
    assert.equal((await fetch(base + '/api/phone', { headers: { 'sec-fetch-site': 'same-origin', referer: base + '/' } })).status, 200);
    assert.equal((await fetch(base + '/api/phone')).status, 403, 'a plain local request is not the dashboard');
    assert.equal((await fetch(base + '/api/phone', { headers: { 'sec-fetch-site': 'same-origin', referer: base + '/', 'x-tb-task-token': TASK_TOKEN } })).status, 403, 'an agent');

    // ---------- 2. pairing ----------
    assert.equal((await local('/api/phone/code', 'POST', {}, { 'x-tb-task-token': TASK_TOKEN })).status, 403, 'an agent cannot make a pairing code');
    const { code } = (await local('/api/phone/code', 'POST', {})).data as { code: string };
    assert.match(code, /^[A-Z2-9]{8}$/);
    assert.equal((await phoneReq('/api/phone/pair', { body: { code: 'WRONGCOD', name: 'Pixel' } })).status, 403);
    assert.equal((await phoneReq('/api/phone/pair', { body: { code, name: 'Pixel' }, headers: { origin: 'https://evil.example' } })).status, 403, 'another origin');
    const paired = await phoneReq('/api/phone/pair', { body: { code: code.toLowerCase().replace(/(....)/, '$1-'), name: 'Pixel' } });
    assert.equal(paired.status, 200, JSON.stringify(paired.data));
    assert.match(paired.cookie || '', /^tb_phone=[0-9a-f]{16}\.[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=7776000$/);
    const cookie = paired.cookie!.split(';')[0];
    const secret = cookie.split('.')[1];
    assert.equal((await phoneReq('/api/phone/pair', { body: { code, name: 'Again' } })).status, 403, 'a code works one time');
    const stored = readFileSync(join(tbdir, 'phone.json'), 'utf8');
    assert.ok(!stored.includes(secret), 'the server keeps only the hash');
    assert.equal(statSync(join(tbdir, 'phone.json')).mode & 0o777, 0o600);
    const withCookie = { cookie };
    assert.equal((await phoneReq('/api/phone/session', { headers: withCookie })).data.paired, true);
    assert.equal((await phoneReq('/api/tasks', { headers: withCookie })).status, 200);
    assert.equal((await phoneReq('/api/tasks', { headers: { cookie: cookie.slice(0, -2) + 'xx' } })).status, 401, 'a changed secret');
    assert.equal((await phoneReq('/api/tasks', { headers: { ...withCookie, 'tailscale-user-login': 'other@example.com' } })).status, 403, 'another tailnet user');

    // ---------- 3. approvals: the phone decides a card, an agent cannot use the phone path ----------
    const agent = { 'content-type': 'application/json', 'x-taskboard-token': token, 'x-tb-actor': 't1', 'x-tb-task-token': TASK_TOKEN };
    const permit = await fetch(base + '/api/permits', { method: 'POST', headers: agent, body: JSON.stringify({ reason: 'Phone test', risk: 'none', steps: [{ command: 'echo phone', cwd: work }] }) }).then(r => r.json()) as { permit?: { id: string }; id?: string };
    const permitId = permit.permit?.id || permit.id;
    assert.ok(permitId, JSON.stringify(permit));
    assert.equal((await fetch(base + `/api/permits/${permitId}/decide`, { method: 'POST', headers: { ...agent, origin: base }, body: JSON.stringify({ approve: false }) })).status, 403, 'an agent on the local port');
    assert.equal((await phoneReq(`/api/permits/${permitId}/decide`, { body: { approve: false }, headers: { ...agent } })).status, 401, 'an agent on the phone port has no cookie');
    assert.equal((await phoneReq(`/api/permits/${permitId}/decide`, { body: { approve: false }, headers: { ...withCookie, origin: 'https://evil.example' } })).status, 403, 'another origin with the cookie');
    const decided = await phoneReq(`/api/permits/${permitId}/decide`, { body: { approve: false, comment: 'from the phone' }, headers: withCookie });
    assert.equal(decided.status, 200, JSON.stringify(decided.data));
    const card = (await local('/api/approvals')).data.find((a: { payload?: { permitId?: string } }) => a.payload?.permitId === permitId);
    assert.equal(card?.state, 'denied');
    assert.equal(card?.decidedBy?.by, 'user');
    // the local port still refuses the phone origin
    assert.equal((await fetch(base + '/api/phone/code', { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: '{}' })).status, 403);
    // a paired phone is not the Mac's dashboard for phone settings
    assert.equal((await phoneReq('/api/phone', { headers: withCookie })).status, 403);
    assert.equal((await phoneReq('/api/phone/code', { body: {}, headers: withCookie })).status, 403, 'a paired phone cannot make a pairing code');

    // ---------- 4. the event socket ----------
    const open = (headers: Record<string, string>, path = '/ws/events') => new Promise<string>(resolve => {
      const ws = new WebSocket(`ws://127.0.0.1:${phonePort}${path}`, { headers });
      ws.on('message', m => { resolve(JSON.parse(m.toString()).type); ws.close(); });
      ws.on('unexpected-response', (_q, r) => resolve(`HTTP ${r.statusCode}`));
      ws.on('error', e => resolve(`error ${e.message}`));
    });
    assert.equal(await open({ ...ts, origin: ORIGIN }), 'HTTP 401');
    assert.equal(await open({ ...ts, ...withCookie, origin: 'https://evil.example' }), 'HTTP 403');
    assert.equal(await open({ ...ts, ...withCookie, origin: ORIGIN }), 'hello');
    assert.equal(await open({ ...ts, ...withCookie }), 'HTTP 403', 'a socket without an origin');
    // the browser view of a task (PhoneBrowser.tsx): only a paired phone, and never the agent's DevTools address
    assert.equal(await open({ ...ts, origin: ORIGIN }, '/ws/browser?id=t1&size=keep'), 'HTTP 401');
    assert.equal(await open({ ...ts, ...withCookie, origin: ORIGIN }, '/ws/browser?id=t1&size=keep'), 'state');
    assert.match(await open({ ...ts, ...withCookie, origin: ORIGIN }, '/ws/cdp/t1?key=x'), /^HTTP 40|^error/);

    // ---------- 5. push subscription, revoke, forget ----------
    assert.equal((await phoneReq('/api/phone/push', { body: { subscription: { endpoint: 'http://127.0.0.1:4317/api/restart', keys: { p256dh: 'a', auth: 'b' } } }, headers: withCookie })).status, 400);
    assert.equal((await phoneReq('/api/phone/push', { body: { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'a', auth: 'b' } } }, headers: withCookie })).data.device.push, true);
    const list = (await local('/api/phone')).data.devices as { id: string; name: string; push: boolean }[];
    assert.deepEqual(list.map(d => [d.name, d.push]), [['Pixel', true]]);
    assert.ok(!JSON.stringify(list).includes('fcm.googleapis.com'), 'the dashboard does not get the push address');
    assert.equal((await local(`/api/phone/devices/${list[0].id}`, 'DELETE')).status, 200);
    assert.equal((await phoneReq('/api/tasks', { headers: withCookie })).status, 401, 'a revoked phone');
    assert.equal((await phoneReq('/api/phone/session', { headers: withCookie })).data.paired, false);

    // a second phone forgets itself
    const code2 = (await local('/api/phone/code', 'POST', {})).data.code;
    const p2 = await phoneReq('/api/phone/pair', { body: { code: code2, name: 'Tablet' } });
    const cookie2 = { cookie: p2.cookie!.split(';')[0] };
    const forgot = await phoneReq('/api/phone/forget', { body: {}, headers: cookie2 });
    assert.match(forgot.cookie || '', /Max-Age=0/);
    assert.equal((await phoneReq('/api/tasks', { headers: cookie2 })).status, 401);

    // five wrong entries end a code
    const code3 = (await local('/api/phone/code', 'POST', {})).data.code;
    for (let i = 0; i < 5; i++) await phoneReq('/api/phone/pair', { body: { code: 'AAAAAAAA', name: 'x' } });
    assert.equal((await phoneReq('/api/phone/pair', { body: { code: code3, name: 'x' } })).status, 403);

    // ---------- 6. turn it off: the listener stops ----------
    assert.equal((await local('/api/phone/settings', 'PUT', { enabled: false })).data.status.listening, false);
    await assert.rejects(fetch(pbase + '/api/phone/session', { headers: ts }));

    // nothing secret in the server output
    for (const s of [secret, code, code2, code3]) assert.ok(!output.includes(s), 'a secret in the log');
  } finally {
    await resources.stopChild(child);
  }
});
