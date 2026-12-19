import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const names = ['a', 'b'].map(side => `remote-audit-${process.pid}-${side}`);
const folders = names.map(name => join(tmpdir(), 'taskboard-sandbox', name));
const sand = (action, name) => {
  console.log(`$ node scripts/sandbox.mjs ${action} --name ${name}`);
  console.log(execFileSync(process.execPath, ['scripts/sandbox.mjs', action, '--name', name], { encoding: 'utf8' }).trim());
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const load = folder => JSON.parse(readFileSync(join(folder, 'sandbox.json'), 'utf8')).url;
const body = { title: 'Audit route', folder: '/nonexistent-audit-folder', agent: 'codex', worktree: false, machine: 'target' };

try {
  const vault = join(folders[1], 'vault');
  const tasks = join(vault, 'tasks');
  mkdirSync(join(tasks, 'audit-task', 'outbox'), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(tasks, 'audit-task.md'), `---
id: audit-task
num: 1
title: Audit task
agent: claude
status: parked
cwd: ${vault}
folder: ${vault}
session: audit-task
sessionId: fixture
created: '${now}'
updated: '${now}'
statusAt: '${now}'
scopes:
  - id: audit
    name: audit
    kind: read
    path: ${vault}
---
# Audit task

Audit description.
`);
  const primary = readFileSync(join(tasks, 'audit-task.md'), 'utf8');
  const secondary = primary.split('scopes:')[0]
    .replaceAll('audit-task', 'audit-other').replace('num: 1', 'num: 2').replace('Audit task', 'Audit other');
  writeFileSync(join(tasks, 'audit-other.md'), secondary + '---\n# Audit other\n\nOther audit task.\n');
  writeFileSync(join(tasks, 'audit-task', 'log.md'), 'Audit log.\n');
  writeFileSync(join(tasks, 'audit-task', 'outbox', 'audit.md'), 'Audit document.\n');
  sand('start', names[0]);
  sand('start', names[1]);
  const [source, target] = folders.map(load);
  const [sourceToken, targetToken] = folders.map(folder => readFileSync(join(folder, 'tbdir', 'token'), 'utf8').trim());
  const call = async (base, method, path, payload, label, expected, select = value => value, auth = { origin: base }) => {
    const headers = { ...auth, 'content-type': 'application/json' };
    const response = await fetch(base + path, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
    const value = response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text();
    const shown = select(value);
    console.log(`${label} ${base === source ? 'A' : 'B'} ${method} ${path} => ${response.status} ${JSON.stringify(shown)}`);
    assert.equal(response.status, expected, label);
    return value;
  };
  const a = (method, path, payload, label, expected, select) => call(source, method, path, payload, label, expected, select);
  const b = (method, path, payload, label, expected, select) => call(target, method, path, payload, label, expected, select);
  const task = '/api/tasks/target~audit-task';
  await a('POST', '/api/machines', { name: 'Target', url: target, token: 'invalid-sandbox-test-token' }, 'T01', 400, value => value.error);
  await a('POST', '/api/machines', { name: 'Target', url: target, token: targetToken }, 'T02', 200, value => value.id);
  for (let i = 0; i < 50; i++) {
    if ((await (await fetch(source + '/api/machines')).json()).some(machine => machine.id === 'target' && machine.online)) break;
    await delay(100);
  }
  const paired = await a('GET', '/api/machines', undefined, 'T03', 200, value => value.map(({ id, online }) => ({ id, online })));
  assert.ok(paired.some(machine => machine.id === 'target' && machine.online));
  assert.ok((await a('GET', '/api/tasks', undefined, 'T04', 200, value => value.map(task => task.id))).some(task => task.id === 'target~audit-task'));
  assert.deepEqual(await a('GET', task + '/desc', undefined, 'T05', 200), { desc: 'Audit description.' });
  assert.equal(await a('GET', task + '/log', undefined, 'T06', 200), 'Audit log.\n');
  await a('POST', task + '/status', { status: 'parked' }, 'T07', 200, value => value.status);
  await a('POST', task + '/seen', {}, 'T08', 200);
  assert.ok((await b('GET', '/api/tasks', undefined, 'T08', 200, value => value.map(({ id, seenAt }) => ({ id, seen: !!seenAt })))).some(task => task.id === 'audit-task' && task.seenAt));
  const docs = await a('GET', task + '/docs', undefined, 'T09', 200, value => value.outbox.map(file => file.name));
  const file = docs.outbox.find(file => file.name === 'audit.md');
  assert.ok(file);
  const fileQuery = new URLSearchParams({ machine: 'target', path: file.path });
  assert.equal(await a('GET', '/api/file?' + fileQuery, undefined, 'T10', 200), 'Audit document.\n');
  await a('GET', '/api/folders?machine=target', undefined, 'T11', 200, value => Object.keys(value));
  await a('GET', '/api/browse?machine=target&path=' + encodeURIComponent(vault), undefined, 'T12', 200, value => Object.keys(value));
  await a('POST', '/api/tasks', body, 'T13', 400, value => value.error);
  const groupList = '/api/groups?machine=target';
  const infoPath = '/api/info?machine=target';
  const sourceName = (await a('GET', '/api/info', undefined, 'P01', 200, value => value.machine)).machine;
  const before = await call(source, 'GET', infoPath, undefined, 'P01', 200, value => value.machine, {});
  assert.equal(before.url, target);
  await a('PATCH', infoPath, { name: 'Unpaired change' }, 'P02', 403, value => value.error);
  await b('POST', '/api/machines', { name: 'Source', url: source, token: sourceToken }, 'P03', 200, value => value.id);
  await call(source, 'PATCH', infoPath, { name: 'Token-only change' }, 'P04', 403, value => value.error,
    { 'x-taskboard-token': sourceToken });
  await call(target, 'PATCH', '/api/info', { name: 'Unsigned change', peerDashboardMethod: 'PATCH' }, 'P05', 403, value => value.error,
    { 'x-taskboard-token': targetToken });
  await a('PATCH', infoPath, { controllerCanApprovePermits: true }, 'P06', 400, value => value.error);
  assert.equal((await b('GET', '/api/info', undefined, 'P06', 200, value => value.settings.permissions.controllerCanApprovePermits))
    .settings.permissions.controllerCanApprovePermits, false);
  const settings = await a('PATCH', infoPath, { name: 'Audit target changed' }, 'P07', 200, value => value.machine);
  assert.equal(settings.machine, 'Audit target changed');
  assert.equal((await b('GET', '/api/info', undefined, 'P07', 200, value => value.machine)).machine, settings.machine);
  assert.equal((await a('GET', '/api/info', undefined, 'P07', 200, value => value.machine)).machine, sourceName);
  await a('PATCH', '/api/info?machine=missing', { name: 'Wrong target' }, 'P08', 404, value => value.error);

  const group = await a('POST', groupList, { name: 'Target group', tasks: ['audit-task'] }, 'P09', 200, value => value.name);
  const localGroup = '/api/groups/' + encodeURIComponent(group.id);
  const peerGroup = localGroup + '?machine=target';
  assert.deepEqual(await a('GET', '/api/groups?own=1', undefined, 'P09', 200), []);
  const updated = await a('PATCH', peerGroup, { name: 'Renamed group', tasks: ['audit-task'] }, 'P10', 200, value => value.name);
  assert.equal(updated.name, 'Renamed group');
  const next = await a('POST', groupList, { name: 'Second group', tasks: ['audit-other'] }, 'P11', 200, value => value.name);
  const moved = await a('POST', '/api/groups/move?machine=target',
    { taskId: 'audit-task', fromId: group.id, toId: next.id }, 'P12', 200, value => value.map(item => item.tasks));
  assert.deepEqual(moved.map(item => item.tasks), [[], ['audit-other', 'audit-task']]);
  const ordered = await a('POST', '/api/groups/order?machine=target', { ids: [next.id, group.id] }, 'P13', 200, value => value.map(item => item.name));
  assert.equal(ordered[0].id, next.id);
  const reordered = await a('POST', '/api/groups/' + encodeURIComponent(next.id) + '/order?machine=target',
    { ids: ['audit-task', 'audit-other'] }, 'P14', 200, value => value.tasks);
  assert.deepEqual(reordered.tasks, ['audit-task', 'audit-other']);
  await a('DELETE', peerGroup, undefined, 'P15', 200, value => value.name);
  await a('POST', '/api/groups/restore?machine=target', updated, 'P16', 200);
  await a('POST', '/api/groups/restore?machine=target', updated, 'P36', 409, value => value.error);
  const readGroups = await a('GET', groupList, undefined, 'P16', 200, value => value.map(item => item.name));
  assert.ok(readGroups.some(item => item.id === group.id && item.name === 'Renamed group'));
  assert.ok(!readGroups.some(item => 'peerDashboardMethod' in item || 'at' in item));
  const targetGroups = await b('GET', '/api/groups', undefined, 'P16', 200, value => value.map(item => item.name));
  assert.deepEqual(readGroups, targetGroups);
  assert.deepEqual(await a('GET', '/api/groups?own=1', undefined, 'P16', 200), []);

  await a('POST', '/api/groups/restore?machine=target', { id: 'invalid/group' }, 'P25', 400, value => value.error);
  const localOnly = [
    ['GET', '/api/approvals'],
    ['GET', '/api/approvals/audit'],
    ['POST', '/api/approvals/audit/approve'],
    ['POST', '/api/approvals/audit/deny'],
    ['POST', '/api/approvals/audit/dismiss'],
    ['POST', '/api/approvals/audit/undo'],
    ['POST', '/api/approvals/audit/refresh'],
    ['POST', '/api/approvals/audit/return'],
    ['POST', '/api/approvals/audit/allow-always'],
    ['GET', '/api/pending'],
    ['POST', '/api/pending/audit/answer'],
    ['GET', '/api/managers'],
    ['GET', '/api/manager/audit'],
    ['POST', '/api/manager/audit'],
    ['GET', '/api/manager/audit/cards'],
    ['POST', '/api/manager/audit/cards/audit/decide'],
    ['POST', '/api/manager/audit/archive/audit-task'],
    ['GET', '/api/delegation/audit'],
    ['GET', '/api/delegation/audit-group'],
    ['POST', '/api/delegation/audit-group'],
    ['POST', '/api/delegation/revoke-all'],
    ['GET', '/api/accounts'],
    ['POST', '/api/accounts'],
    ['PATCH', '/api/accounts/audit'],
    ['DELETE', '/api/accounts/audit'],
    ['POST', '/api/accounts/audit/login'],
    ['POST', '/api/accounts/audit/clear-limit'],
    ['POST', '/api/accounts/audit/probe'],
    ['POST', '/api/accounts/audit/reset'],
    ['GET', '/api/a2anotes/status'],
    ['GET', '/api/a2anotes/people'],
    ['GET', '/api/a2anotes/messages'],
    ['GET', '/api/a2anotes/messages/audit'],
    ['GET', '/api/a2anotes/triage'],
    ['POST', '/api/a2anotes/sync'],
    ['POST', '/api/a2anotes/drafts'],
    ['POST', '/api/a2anotes/files'],
    ['POST', '/api/a2anotes/messages/audit/revise'],
    ['POST', '/api/a2anotes/messages/audit/approve'],
    ['POST', '/api/a2anotes/messages/audit/ack'],
    ['POST', '/api/a2anotes/messages/audit/send'],
    ['POST', '/api/a2anotes/messages/audit/retry-send'],
    ['POST', '/api/a2anotes/messages/audit/route'],
    ['POST', '/api/a2anotes/messages/audit/propose-route'],
    ['POST', '/api/notes'],
    ['GET', '/api/browser-template'],
    ['POST', '/api/browser-template/start'],
    ['POST', '/api/browser-template/stop'],
    ['POST', '/api/browser-template/sound'],
    ['POST', '/api/browser-template/window'],
    ['GET', '/api/docs/all'],
    ['GET', '/api/docs/edges'],
    ['POST', '/api/docs/read'],
    ['POST', '/api/docs/send'],
    ['POST', '/api/folders/pin'],
  ];
  for (const [method, path] of localOnly) {
    const refusal = await a(method, path + '?machine=target', method === 'GET' ? undefined : {},
      'P26', 400, value => value.error);
    assert.equal(refusal.error, 'This action cannot select a peer machine.');
  }
  await a('GET', task + '/browser', undefined, 'T18', 200, value => ({ running: value.running }));
  await a('GET', task + '/procs', undefined, 'T19', 200);
  const browserHelp = task + '/browser/ask';
  assert.equal((await a('POST', browserHelp, { reason: 'Audit browser help' }, 'P27', 200)).ask?.reason, 'Audit browser help');
  const browserMeta = join(folders[1], 'tbdir', 'browsers', 'audit-task', 'browser.json');
  assert.equal(JSON.parse(readFileSync(browserMeta, 'utf8')).ask?.reason, 'Audit browser help');
  console.log('P27 B browser metadata contains the help request.');

  assert.equal((await a('POST', browserHelp, { reason: '' }, 'P28', 200)).ask, null);
  await call(source, 'POST', task + '/browser/upload', { name: 'audit.txt', data: 'YXVkaXQ=' },
    'P29', 403, value => value.error, { 'x-taskboard-token': sourceToken });
  const browserUpload = await a('POST', task + '/browser/upload', {
    name: 'audit.txt', type: 'text/plain', data: Buffer.from('audit browser upload').toString('base64'),
  }, 'P30', 200, value => ({ hasID: !!value.id }));
  assert.ok(browserUpload.id);
  await a('GET', task + '/browser/shot', undefined, 'P31', 204);

  const procName = 'audit-print';
  await a('POST', task + '/procs', { name: procName, command: 'printf AUDIT_PROCESS' }, 'P32', 200, value => value.name);
  const procPath = task + '/procs/' + procName;
  const procLog = async () => (await fetch(source + procPath + '/log', {
    signal: AbortSignal.timeout(1000),
  })).text();
  for (let i = 0; i < 40; i++) {
    if ((await procLog()).includes('AUDIT_PROCESS')) break;
    await delay(100);
  }
  assert.match(await a('GET', procPath + '/log', undefined, 'P33', 200), /AUDIT_PROCESS/);
  const targetProcs = await b('GET', '/api/tasks/audit-task/procs', undefined, 'P34', 200, value => value.map(item => item.name));
  assert.ok(targetProcs.some(item => item.name === procName));
  await a('POST', procPath + '/remove', {}, 'P35', 200, value => value.name);
  assert.deepEqual(await b('GET', '/api/tasks/audit-task/procs', undefined, 'P35', 200), []);
  const socket = `tbsb-${names[1]}`;
  console.log(`$ tmux -L ${socket} new-session -d -s audit-task /bin/sh`);
  execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', 'audit-task', '/bin/sh']);
  await new Promise((resolve, reject) => {
    const url = new URL(source.replace('http:', 'ws:') + '/ws/term');
    url.search = new URLSearchParams({ task: 'target~audit-task', cols: '100', rows: '30', token: sourceToken });
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { ws.close(); reject(new Error('Terminal output timeout')); }, 8000);
    ws.on('error', reject);
    let sent = false;
    ws.on('message', raw => {
      if (!raw.toString().includes('AUDIT_READY')) return;
      if (!raw.toString().includes('AUDIT_READY_DONE')) {
        if (sent) return;
        sent = true;
        ws.send("printf '%s%s\\n' AUDIT_READY _DONE\r");
        return;
      }
      clearTimeout(timer);
      ws.close();
      resolve();
    });
    execFileSync('tmux', ['-L', socket, 'send-keys', '-t', 'audit-task:0.0', 'echo AUDIT_READY', 'Enter']);
  });
  console.log('T20 A GET /ws/term?task=target~audit-task => AUDIT_READY then AUDIT_READY_DONE');
  const cliEnv = { ...process.env, TB_URL: source, TB_TOKEN_FILE: join(folders[0], 'tbdir', 'token') };
  delete cliEnv.TASK_ID;
  for (const [id, args] of [['T21', ['show', 'target~audit-task']], ['T22', ['log', 'target~audit-task']], ['T23', ['park', 'target~audit-task']]]) {
    console.log(`${id} $ node bin/tb ${args.join(' ')}`);
    console.log(execFileSync(process.execPath, ['bin/tb', ...args], { env: cliEnv, encoding: 'utf8' }).trim());
  }
  assert.equal((await a('POST', task + '/status', { status: 'idle' }, 'T25', 200, value => value.status)).status, 'idle');
  const scopePath = task + '/scopes/audit/remove';
  await call(source, 'POST', scopePath, { confirm: false }, 'P22', 403, value => value.error,
    { 'x-taskboard-token': sourceToken });
  const removed = await a('POST', scopePath, { confirm: false }, 'P23', 200, value => value.result);
  assert.match(removed.result, /^Removed read access/);
  const targetTasks = await b('GET', '/api/tasks', undefined, 'P23', 200, value => value.map(task => task.scopes));
  assert.deepEqual(targetTasks.find(task => task.id === 'audit-task')?.scopes, []);
  assert.deepEqual(targetTasks.map(task => task.id), ['audit-other', 'audit-task']);
  const sourceTasks = await a('GET', '/api/tasks', undefined, 'P24', 200, value => value.map(task => task.id));
  assert.deepEqual(sourceTasks.map(task => task.id), ['target~audit-other', 'target~audit-task']);
  await a('POST', task + '/status', { status: 'archived' }, 'T27', 200, value => value.status);
  const archived = await b('GET', '/api/tasks', undefined, 'T27', 200,
    value => value.map(({ id, status }) => ({ id, status })));
  assert.equal(archived.find(task => task.id === 'audit-task')?.status, 'archived');
  await a('GET', '/api/tasks/unknown~audit-task/desc', undefined, 'T28', 404, value => value.error);
  await a('DELETE', '/api/machines/target', undefined, 'T24', 200);
  assert.ok(!(await a('GET', '/api/machines', undefined, 'T24', 200, value => value.map(machine => machine.id))).some(machine => machine.id === 'target'));
} finally {
  for (const [index, name] of names.entries()) {
    const state = join(folders[index], 'tbdir');
    console.log(`$ TASKBOARD_DIR=${state} node scripts/stop.mjs`);
    console.log(execFileSync(process.execPath, ['scripts/stop.mjs'], {
      env: { ...process.env, TASKBOARD_DIR: state }, encoding: 'utf8',
    }).trim());
    if (index === 1) {
      const socket = `tbsb-${name}`;
      console.log(`$ tmux -L ${socket} kill-server`);
      try { execFileSync('tmux', ['-L', socket, 'kill-server']); } catch {}
    }
  }
}
