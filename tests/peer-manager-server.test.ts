// Two real Taskboard servers, "alpha-laptop" and "beta-studio", paired over the machine link (with a fake `tailscale`
// program): the dashboard of alpha sets the manager of a group that belongs to beta.
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
async function freePort() {
  const s = createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const n = (s.address() as import('node:net').AddressInfo).port; await new Promise<void>(r => s.close(() => r())); return n;
}
async function until<T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 200; i++) { try { const v = await read(); if (v) return v; } catch (e) { last = e; } await delay(100); }
  throw new Error(`Timed out: ${what}${last ? ` (${last})` : ''}`);
}

test('the dashboard sets the manager of a group of a paired machine over the machine link', { timeout: 150000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-peer-manager-')));
  const names = { alpha: 'Alpha-Laptop', beta: 'Beta-Studio' };
  type Name = keyof typeof names;
  const ids = { alpha: 'aaaaaaaa-1111-4111-8111-111111111111', beta: 'bbbbbbbb-2222-4222-8222-222222222222' };
  const tokens = { alpha: 'a'.repeat(48), beta: 'b'.repeat(48) };
  const ports = { alpha: await freePort(), beta: await freePort() }, linkPorts = { alpha: await freePort(), beta: await freePort() };
  const url = { alpha: `http://127.0.0.1:${ports.alpha}`, beta: `http://127.0.0.1:${ports.beta}` };
  const socket = (n: Name) => `tb-peer-manager-${ports[n]}`, key = randomBytes(32).toString('hex');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TASK_|TB_|TASKBOARD_)/.test(k)));
  const children: ChildProcess[] = [], output = { alpha: '', beta: '' };
  const fake = join(root, 'tailscale');
  writeFileSync(fake, `#!/usr/bin/env node
const d = JSON.parse(require('fs').readFileSync(process.env.TB_FAKE_TAILSCALE, 'utf8')), [cmd] = process.argv.slice(2);
process.stdout.write(JSON.stringify(cmd === 'whois' ? d.whois : d.status));
`); chmodSync(fake, 0o755);
  const node = (n: Name) => ({ ID: `node-${n}`, HostName: n, DNSName: `${n}.tail.ts.net.`, UserID: 1, TailscaleIPs: ['127.0.0.1'], Online: true });
  const start = (n: Name) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...clean, TASKBOARD_PORT: String(ports[n]), TASKBOARD_DIR: join(root, n, 'state'), TASKBOARD_VAULT: join(root, n, 'vault'), TASKBOARD_TMUX_SOCKET: socket(n), TASKBOARD_TAILSCALE: fake, TB_FAKE_TAILSCALE: join(root, `${n}.json`) } });
    for (const s of [child.stdout, child.stderr]) s!.on('data', b => { output[n] += b; });
    children.push(child); return child;
  };
  const stop = (c: ChildProcess) => c.exitCode !== null || c.signalCode ? Promise.resolve() : new Promise<void>(r => { c.once('exit', () => r()); c.kill(); });
  for (const [n, other] of [['alpha', 'beta'], ['beta', 'alpha']] as [Name, Name][]) {
    const state = join(root, n, 'state'), tasks = join(root, n, 'vault', 'tasks'), now = new Date().toISOString();
    mkdirSync(state, { recursive: true }); mkdirSync(tasks, { recursive: true });
    writeFileSync(join(state, 'token'), tokens[n]); writeFileSync(join(state, 'machine-id'), ids[n]);
    writeFileSync(join(state, 'machine.json'), JSON.stringify({ name: names[n], controller: { autostart: false, remoteControl: false } }));
    writeFileSync(join(state, 'machines.json'), JSON.stringify([{ id: other, name: names[other], identity: ids[other], url: `tailscale://${other}.tail.ts.net`, token: '',
      link: { device: `node-${other}`, dns: `${other}.tail.ts.net`, key, port: linkPorts[other] } }]));
    writeFileSync(join(state, 'link.json'), JSON.stringify({ enabled: true, port: linkPorts[n] }));
    writeFileSync(join(root, `${n}.json`), JSON.stringify({ status: { BackendState: 'Running', Self: node(n), Peer: { x: node(other) } }, whois: { Node: { StableID: `node-${other}`, Name: `${other}.tail.ts.net.` }, UserProfile: { ID: 1 } } }));
    for (const [id, num, status] of [['lead', n === 'alpha' ? 1 : 7, 'idle'], ['worker', 8, 'idle'], ['aside', 9, 'parked'], ['outside', 10, 'idle']] as const)
      writeFileSync(join(tasks, `${id}.md`), `---\n${Object.entries({ id, num, title: `${id} on ${n}`, agent: 'claude', status, cwd: root, folder: root, session: `${id}-${n}`, created: now, updated: now, statusAt: now }).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n# ${id}\n`);
  }
  type Who = 'user' | 'task' | 'controller' | 'token';
  const secret = (n: Name, ...p: string[]) => readFileSync(join(root, n, 'state', ...p), 'utf8').trim();
  const headers = (n: Name, who: Who): Record<string, string> => who === 'user' ? { origin: url[n] } : { 'x-taskboard-token': tokens[n],
    ...(who === 'task' ? { 'x-tb-actor': 'lead', 'x-tb-task-token': secret(n, 'task-tokens', 'lead') } : who === 'controller' ? { 'x-tb-actor': 'controller', 'x-tb-mail-controller': secret(n, 'mail-controller.token') } : {}) };
  const call = async (n: Name, method: string, path: string, body?: unknown, who: Who = 'user') => {
    const r = await fetch(url[n] + path, { method, headers: { 'content-type': 'application/json', ...headers(n, who) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let data: any = text; try { data = JSON.parse(text); } catch { /* text */ }
    return { status: r.status, data };
  };
  const ok = async (...a: Parameters<typeof call>) => { const r = await call(...a); assert.ok(r.status < 300, `${a[1]} ${a[2]}: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
  const tb = (n: Name, ...args: string[]) => new Promise<{ code: number; out: string }>(done =>
    execFile(process.execPath, ['bin/tb', ...args], { env: { ...clean, TB_URL: url[n], TASKBOARD_PORT: String(ports[n]), TB_TOKEN_FILE: join(root, n, 'state', 'token'), TASKBOARD_DIR: join(root, n, 'state'), TASK_ID: 'controller', TB_MAIL_CONTROLLER_TOKEN: secret(n, 'mail-controller.token') } },
      (e, stdout, stderr) => done({ code: e ? 1 : 0, out: stdout + stderr })));
  const at = '/api/manager/beta~moments';
  const saved = async () => (await ok('beta', 'GET', '/api/groups?own=1')).find((g: any) => g.id === 'moments');
  const refused = async (body: unknown, error: RegExp, who: Who = 'user') => {
    const before = await saved(), r = await call('alpha', 'POST', at, body, who);
    assert.ok(r.status >= 400 && r.status < 500, `${r.status} ${JSON.stringify(r.data)}`); assert.match(r.data?.error || '', error);
    assert.deepEqual(await saved(), before, 'the group did not change');
  };

  try {
    start('alpha'); const beta = start('beta');
    for (const [n, other] of [['alpha', 'beta'], ['beta', 'alpha']] as const)
      await until(async () => (await ok(n, 'GET', '/api/machines')).some((m: any) => m.id === other && m.online), `${n} reaches ${other}`);
    await ok('beta', 'POST', '/api/groups', { name: 'Moments', tasks: ['lead', 'worker', 'aside', 'alpha~lead'] });
    await until(async () => (await ok('alpha', 'GET', '/api/groups')).some((g: any) => g.id === 'beta~moments'), 'alpha shows the group');

    await t.test('alpha reads the manager settings of the group with ids of alpha', async () => {
      const s = await ok('alpha', 'GET', at);
      assert.deepEqual([s.group.id, s.group.machine.id, s.group.tasks, s.manager], ['beta~moments', 'beta', ['beta~lead', 'beta~worker', 'beta~aside', 'lead'], null]);
      assert.deepEqual(Object.keys(s.presets), ['watch', 'direct', 'create']);
    });

    await t.test('a task of beta becomes the manager, and beta keeps the role', async () => {
      await ok('alpha', 'POST', at, { task: 'beta~lead', preset: 'watch' });
      const g = await saved();
      assert.deepEqual([g.manager, g.managerPreset], ['lead', 'watch']);
      assert.match(readFileSync(join(root, 'beta', 'vault', 'groups', 'moments.md'), 'utf8'), /manager: lead/);
      assert.ok(existsSync(join(root, 'beta', 'vault', 'tasks', 'lead', 'outbox', 'board.md')), 'beta made the pages of the manager');
      // the list of alpha is new at once, without a wait for the next poll
      assert.equal((await ok('alpha', 'GET', '/api/groups')).find((x: any) => x.id === 'beta~moments').manager, 'beta~lead');
      const s = await ok('alpha', 'GET', at);
      assert.deepEqual([s.group.manager, s.manager.id, s.preset], ['beta~lead', 'beta~lead', 'watch']);
      assert.deepEqual([s.actions[0].actor, s.actions[0].action, s.actions[0].target], ['user', 'set-role', 'beta~lead']);
      await ok('alpha', 'POST', at, { task: 'beta~worker' });
      assert.equal((await saved()).manager, 'worker');
    });

    await t.test('beta refuses what it refuses on its own dashboard', async () => {
      await refused({ task: 'beta~outside' }, /live task in this group/);
      await refused({ task: 'beta~aside' }, /Bring this task back first/);
      await refused({ task: 'beta~missing' }, /does not exist/);
      await refused({ task: 'beta~lead', preset: 'nope' }, /Choose the preset/);
      await refused({ task: 'lead' }, /must be a task of the machine that holds the group/);
    });

    await t.test('a group of alpha takes no manager of beta', async () => {
      await ok('alpha', 'POST', '/api/groups', { name: 'Mixed', tasks: ['lead', 'beta~lead'] });
      const r = await call('alpha', 'POST', '/api/manager/mixed', { task: 'beta~lead' });
      assert.equal(r.status, 400); assert.match(r.data.error, /must be a task of the machine that holds the group/);
    });

    await t.test('only a dashboard changes it: no task, controller, token or unsigned request', async () => {
      for (const who of ['task', 'controller', 'token'] as const) await refused({ task: 'beta~lead' }, /This group belongs to Beta-Studio/, who);
      // a caller with the token of beta that claims to be a dashboard, without the signature of a paired machine
      const r = await call('beta', 'POST', '/api/manager/moments', { task: 'lead', peerDashboardMethod: 'POST' }, 'token');
      assert.equal(r.status, 403); assert.equal((await saved()).manager, 'worker');
      const cli = await tb('alpha', 'manager', 'set', 'beta#7', '--group', 'Moments', '--user-request', 'Make beta#7 the manager of Moments.');
      assert.equal(cli.code, 1); assert.match(cli.out, /This group belongs to Beta-Studio/);
      const none = await tb('alpha', 'manager', 'remove', '--group', 'Nope', '--user-request', 'x');
      assert.equal(none.code, 1); assert.match(none.out, /no group Nope/);
    });

    await t.test('alpha removes the manager, and reports a machine that is off', async () => {
      await ok('alpha', 'POST', at, { task: null });
      assert.equal((await saved()).manager, undefined);
      await stop(beta);
      const r = await call('alpha', 'POST', at, { task: 'beta~lead' });
      assert.equal(r.status, 502); assert.match(r.data.error, /Beta-Studio is not reachable\. Nothing was sent\./);
    });
  } catch (e) { console.error(output); throw e; }
  finally {
    await Promise.all(children.map(stop));
    for (const n of ['alpha', 'beta'] as const) await new Promise<void>(r => execFile('tmux', ['-L', socket(n), 'kill-server'], () => r()));
    rmSync(root, { recursive: true, force: true });
  }
});
