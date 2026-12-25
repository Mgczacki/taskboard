// Two real Taskboard servers, "alpha" and "beta", that are paired with each other. Both have a task #1 and a group "Release".
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
async function port() {
  const s = createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const n = (s.address() as import('node:net').AddressInfo).port; await new Promise<void>(r => s.close(() => r())); return n;
}
async function until<T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) { try { const v = await read(); if (v) return v; } catch { /* not ready */ } await delay(100); }
  throw new Error(`Timed out: ${what}`);
}

test('tasks have machine addresses and groups belong to one machine', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-fleet-'));
  const ids = { alpha: 'aaaaaaaa-1111-4111-8111-111111111111', beta: 'bbbbbbbb-2222-4222-8222-222222222222' };
  const tokens = { alpha: 'a'.repeat(48), beta: 'b'.repeat(48) };
  const ports = { alpha: await port(), beta: await port() };
  const url = { alpha: `http://127.0.0.1:${ports.alpha}`, beta: `http://127.0.0.1:${ports.beta}` };
  type Name = keyof typeof ids;
  const children: ChildProcess[] = [];
  const start = (name: Name) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: resolve('.'), stdio: 'ignore',
      env: { ...process.env, TASKBOARD_PORT: String(ports[name]), TASKBOARD_DIR: join(root, name, 'state'), TASKBOARD_VAULT: join(root, name, 'vault'), TASKBOARD_TMUX_SOCKET: `tb-fleet-${ports[name]}` } });
    children.push(child); return child;
  };
  for (const [name, peer] of [['alpha', 'beta'], ['beta', 'alpha']] as [Name, Name][]) {
    const state = join(root, name, 'state'), tasks = join(root, name, 'vault', 'tasks');
    mkdirSync(state, { recursive: true }); mkdirSync(tasks, { recursive: true });
    writeFileSync(join(state, 'token'), tokens[name]); writeFileSync(join(state, 'machine-id'), ids[name]);
    writeFileSync(join(state, 'machine.json'), JSON.stringify({ name: name === 'beta' ? 'Beta-Host' : name, controller: { autostart: false } }));
    writeFileSync(join(state, 'machines.json'), JSON.stringify([{ id: peer, name: peer, url: url[peer], token: tokens[peer] }]));
    const now = new Date().toISOString();
    writeFileSync(join(tasks, 'fix-1.md'), `---\nid: fix-1\nnum: 1\ntitle: Fix on ${name}\nagent: claude\nstatus: parked\ncwd: ${root}\nfolder: ${root}\nsession: fix-1\ncreated: '${now}'\nupdated: '${now}'\nstatusAt: '${now}'\ndesc: test\n---\n`);
  }
  const call = async (name: Name, method: string, path: string, body?: unknown, dashboard = true) => {
    const r = await fetch(url[name] + path, { method, headers: { 'content-type': 'application/json', ...(dashboard ? { origin: url[name] } : { 'x-taskboard-token': tokens[name] }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => null) as any };
  };
  const ok = async (...a: Parameters<typeof call>) => { const r = await call(...a); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  const tb = (name: Name, ...args: string[]) => new Promise<{ code: number; out: string }>(done => {
    const env: NodeJS.ProcessEnv = { ...process.env, TB_URL: url[name], TASKBOARD_PORT: String(ports[name]), TB_TOKEN_FILE: join(root, name, 'state', 'token') };
    delete env.TASK_ID;
    execFile(process.execPath, ['bin/tb', ...args], { env }, (e, stdout, stderr) => done({ code: e ? 1 : 0, out: stdout + stderr }));
  });
  try {
    start('alpha'); let betaServer = start('beta');
    for (const [name, peer] of [['alpha', 'beta'], ['beta', 'alpha']] as const)
      await until(async () => (await ok(name, 'GET', '/api/machines')).some((m: any) => m.id === peer && m.online && m.identity === ids[peer] && m.address === (peer === 'beta' ? 'beta-host' : 'alpha')), `${name} sees ${peer} by its own name`);

    // the same number on both machines
    assert.equal((await ok('alpha', 'GET', '/api/resolve?ref=1')).id, 'fix-1');
    assert.equal((await ok('alpha', 'GET', `/api/resolve?ref=${encodeURIComponent('beta#1')}`)).id, 'beta~fix-1');
    // alpha paired beta as "beta", and beta calls itself Beta-Host: addresses show its own name, and both names reach it
    assert.equal((await ok('alpha', 'GET', `/api/resolve?ref=${encodeURIComponent('beta-host#1')}`)).id, 'beta~fix-1');
    assert.match((await tb('alpha', 'show', '1')).out, /Fix on alpha/);
    assert.match((await tb('alpha', 'show', 'beta#1')).out, /beta-host#1 .*Fix on beta/);
    assert.match((await tb('alpha', 'info')).out, /alpha#<number> · identity aaaaaaaa/);

    // each machine has its own group "Release"; alpha puts its task and beta's task into beta's group
    await ok('alpha', 'POST', '/api/groups', { name: 'Release', tasks: ['fix-1'] });
    await ok('beta', 'POST', '/api/groups', { name: 'Release', tasks: ['fix-1'] });
    // each server reads the groups of the other with its own poll, so wait for both
    for (const name of ['alpha', 'beta'] as const)
      await until(async () => (await ok(name, 'GET', '/api/groups')).length === 2, `${name} shows both groups`);
    const changed = await ok('alpha', 'PATCH', '/api/groups/beta~release', { add: 'fix-1' });
    assert.deepEqual([changed.id, changed.machine.id, changed.tasks], ['beta~release', 'beta', ['beta~fix-1', 'fix-1']]);
    const onBeta = await ok('beta', 'GET', '/api/groups');
    assert.deepEqual(onBeta.find((g: any) => g.id === 'release').tasks, ['fix-1', 'alpha~fix-1']);
    assert.deepEqual(onBeta.find((g: any) => g.id === 'alpha~release').tasks, ['alpha~fix-1']);
    assert.match(readFileSync(join(root, 'beta', 'vault', 'groups', 'release.md'), 'utf8'), new RegExp(`${ids.alpha}~fix-1`));
    assert.deepEqual((await ok('alpha', 'GET', '/api/groups')).find((g: any) => g.id === 'release').tasks, ['fix-1']);
    const board = await ok('beta', 'GET', '/api/board?group=release');
    assert.deepEqual(board.columns.free.map((r: any) => r.ref), ['#1', 'alpha#1']);
    const list = await tb('alpha', 'group', 'list');
    assert.match(list.out, /Release \(1\)  on alpha \(this machine\)\n/); assert.match(list.out, /Release \(2\)  on Beta-Host, id beta~release/);
    const filtered = (await tb('alpha', 'list', '--group', 'beta~release')).out;
    assert.match(filtered, /Fix on alpha/); assert.match(filtered, /beta-host#1 .*Fix on beta/);

    // --machine and --not-machine: a task follows its machine, a group follows its owner
    const lines = async (...a: string[]) => (await tb('alpha', ...a)).out.trim().split('\n');
    for (const only of [['--machine', 'beta-host'], ['--machine', 'beta'], ['--machine', 'bbbbbbbb'], ['--not-machine', 'local']]) {
      const l = await lines('list', ...only); assert.equal(l.length, 1); assert.match(l[0], /Fix on beta/);
      const g = await lines('group', 'list', ...only); assert.equal(g.length, 1); assert.match(g[0], /beta~release/);
    }
    assert.match((await lines('list', '--machine', 'local')).join(), /^#1 .*Fix on alpha$/);
    assert.equal((await lines('list', '--machine', 'local,beta')).length, 2);
    assert.deepEqual(await lines('list', '--group', 'beta~release', '--machine', 'local'), await lines('list', '--machine', 'alpha'));
    const unknown = await tb('alpha', 'list', '--machine', 'nope');
    assert.equal(unknown.code, 1); assert.match(unknown.out, /No machine nope\. Machines: alpha .*beta-host/);
    assert.equal((await tb('alpha', 'group', 'list', '--machine')).code, 1);

    // only a dashboard changes a group of another machine, and an unpaired machine is refused
    assert.equal((await call('alpha', 'PATCH', '/api/groups/beta~release', { name: 'X' }, false)).status, 403);
    assert.equal((await call('alpha', 'PATCH', '/api/groups/release', { add: 'cccccccc-3333-4333-8333-333333333333~x' })).status, 400);

    // an agent of alpha that writes to beta#1 waits for a card that names both tasks
    const key = readFileSync(join(root, 'alpha', 'state', 'task-tokens', 'fix-1'), 'utf8').trim();
    const sent = await fetch(`${url.alpha}/api/tasks/beta~fix-1/send`, { method: 'POST', body: JSON.stringify({ text: 'hello' }),
      headers: { 'content-type': 'application/json', 'x-taskboard-token': tokens.alpha, 'x-tb-actor': 'fix-1', 'x-tb-task-token': key } });
    assert.equal(sent.status, 202);
    const card = (await sent.json()).approval;
    assert.equal(card.actor, 'fix-1'); assert.match(card.detail, /Source: #1 Fix on alpha\nTarget: beta-host#1 Fix on beta/);

    // a move between groups of two machines, and back
    await ok('alpha', 'PATCH', '/api/groups/beta~release', { remove: 'fix-1' });
    const moved = await ok('alpha', 'POST', '/api/groups/move', { taskId: 'fix-1', fromId: 'release', toId: 'beta~release' });
    assert.deepEqual(moved.map((g: any) => [g.id, g.tasks]), [['release', []], ['beta~release', ['beta~fix-1', 'fix-1']]]);
    await ok('alpha', 'POST', '/api/groups/move', { taskId: 'fix-1', fromId: 'beta~release', toId: 'release' });
    assert.deepEqual((await ok('beta', 'GET', '/api/groups')).find((g: any) => g.id === 'release').tasks, ['fix-1']);

    // order, delete and restore on the machine that owns the group
    await ok('alpha', 'PATCH', '/api/groups/beta~release', { add: 'fix-1' });
    assert.deepEqual((await ok('alpha', 'POST', '/api/groups/beta~release/order', { ids: ['fix-1', 'beta~fix-1'] })).tasks, ['fix-1', 'beta~fix-1']);
    const gone = await ok('alpha', 'DELETE', '/api/groups/beta~release');
    assert.equal((await ok('beta', 'GET', '/api/groups?own=1')).length, 0);
    await ok('alpha', 'POST', '/api/groups/restore', gone);
    assert.deepEqual((await ok('beta', 'GET', '/api/groups?own=1')).map((g: any) => [g.id, g.tasks, g.machine]), [['release', [`${ids.alpha}~fix-1`, 'fix-1'], undefined]]);

    // a machine is paired once, and never with itself
    assert.match((await call('alpha', 'POST', '/api/machines', { name: 'again', url: url.beta, token: tokens.beta })).data.error, /already paired/);
    assert.match((await call('alpha', 'POST', '/api/machines', { name: 'me', url: url.alpha, token: tokens.alpha })).data.error, /identity of this machine/);

    // beta sets its own name, and alpha follows it. Keys and groups do not change. A name that a paired machine has is refused.
    assert.match((await call('beta', 'PATCH', '/api/info', { name: 'Alpha' })).data.error, /already uses this name/);
    await ok('beta', 'PATCH', '/api/info', { name: 'Studio Two' });
    await until(async () => (await ok('alpha', 'GET', '/api/machines')).some((m: any) => m.id === 'beta' && m.name === 'Studio Two' && m.address === 'studio-two'), 'alpha shows the new name of beta');
    assert.equal((await ok('alpha', 'GET', `/api/resolve?ref=${encodeURIComponent('studio-two#1')}`)).id, 'beta~fix-1');
    assert.deepEqual((await ok('alpha', 'GET', '/api/groups')).find((g: any) => g.id === 'beta~release').machine, { id: 'beta', name: 'Studio Two', address: 'studio-two' });
    assert.match((await tb('alpha', 'list', '--group', 'studio-two~release')).out, /studio-two#1 .*Fix on beta/);

    // beta stops: its group stays visible, and a change reports the failure. After a restart its group still has alpha's task.
    const exited = new Promise(r => betaServer.once('exit', r)); betaServer.kill(); await exited;
    await until(async () => (await ok('alpha', 'GET', '/api/machines')).some((m: any) => m.id === 'beta' && !m.online), 'beta is offline');
    assert.ok((await ok('alpha', 'GET', '/api/groups')).some((g: any) => g.id === 'beta~release'));
    assert.equal((await call('alpha', 'PATCH', '/api/groups/beta~release', { remove: 'fix-1' })).status, 502);
    betaServer = start('beta');
    await until(async () => (await ok('beta', 'GET', '/api/groups')).some((g: any) => g.id === 'release' && g.tasks.includes('alpha~fix-1')), 'beta keeps the group');

    // another server at a known address is refused
    const again = new Promise(r => betaServer.once('exit', r)); betaServer.kill(); await again;
    await until(async () => (await ok('alpha', 'GET', '/api/machines')).some((m: any) => m.id === 'beta' && !m.online), 'beta is offline again');
    writeFileSync(join(root, 'beta', 'state', 'machine-id'), 'cccccccc-3333-4333-8333-333333333333');
    start('beta');
    await until(async () => (await ok('alpha', 'GET', '/api/machines')).some((m: any) => m.id === 'beta' && !m.online && /identity changed/.test(m.error)), 'alpha refuses the new identity');
  } finally {
    await Promise.all(children.map(c => c.exitCode !== null || c.signalCode ? null : new Promise(r => { c.once('exit', r); c.kill(); })));
    rmSync(root, { recursive: true, force: true });
  }
});
