import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
// Urgent mode (server/urgent.ts) on a test Taskboard server with its own port, folders and tmux socket, a temporary
// repository and fake tasks. Nothing here uses the real Taskboard. Only the user (a dashboard request) or the controller
// (its token and the user's chat message) turns urgent mode on or off. A task in urgent mode gets each card approved
// at once and has no permit limits.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-urgent-srv-')));
const tbdir = join(root, 'tbdir'), vault = join(root, 'vault'), workspace = join(root, 'workspace');
for (const d of [tbdir, join(vault, 'tasks'), workspace, join(root, 'code')]) mkdirSync(d, { recursive: true });
const socket = resources.socket(`tb-urgent-${process.pid}`);
// this test can run inside a Taskboard task: drop the variables of that task and of the real server
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TASK_|TB_|TASKBOARD_)/.test(k))) as NodeJS.ProcessEnv;
const git = (cwd: string, ...args: string[]) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); if (r.status) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

const main = join(root, 'code', 'app');
mkdirSync(main);
git(main, 'init', '-q', '-b', 'master'); git(main, 'config', 'user.email', 'urgent-test@example.invalid'); git(main, 'config', 'user.name', 'Urgent Test');
writeFileSync(join(main, 'readme.txt'), 'app\n'); git(main, 'add', '-A'); git(main, 'commit', '-q', '-m', 'start');
const wt = (n: number) => { const p = join(root, 'code', `app-wt-${n}`); git(main, 'worktree', 'add', '-q', '-b', `task/t${n}`, p); return realpathSync(p); };
const w1 = wt(1), w2 = wt(2);
const taskNote = (f: Record<string, string | number | boolean>) => writeFileSync(join(vault, 'tasks', `${f.id}.md`),
  `---\n${Object.entries({ created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z', statusAt: '2026-01-01T00:00:00.000Z', ...f }).map(([k, v]) => `${k}: ${typeof v === 'string' ? JSON.stringify(v) : v}`).join('\n')}\n---\n# ${f.title}\n`);
const accounts = [{ id: 'codex-test', agent: 'codex', name: 'codex', dir: join(root, 'accounts', 'codex'), isDefault: false, maxParallel: 8, created: new Date().toISOString() }];
mkdirSync(accounts[0].dir, { recursive: true });
writeFileSync(join(tbdir, 'accounts.json'), JSON.stringify(accounts));
const realMain = realpathSync(main);
for (const [n, cwd] of [[1, w1], [2, w2]] as const) {
  taskNote({ id: `t${n}`, num: n, title: `Task ${n}`, agent: 'codex', account: 'codex-test', status: 'idle', cwd, folder: realMain, branch: `task/t${n}`, worktree: true, session: `task-${n}` });
  mkdirSync(join(vault, 'tasks', `t${n}`), { recursive: true });
}
const TOKENS = { t1: 'a'.repeat(64), t2: 'b'.repeat(64) };
writeFileSync(join(tbdir, 'task-tokens.json'), JSON.stringify(TOKENS));
const transcript = join(root, 'controller.jsonl');
writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'What waits on me?' } }) + '\n');
const userSays = (text: string) => writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: text } }) + '\n', { flag: 'a' });
taskNote({ id: 'controller', num: 0, title: 'Controller', agent: 'claude', role: 'controller', status: 'idle', cwd: workspace, folder: workspace, session: 'controller', transcript });
writeFileSync(join(tbdir, 'machine.json'), JSON.stringify({ name: 'urgent-test', controller: { autostart: false, remoteControl: false } }));

test('urgent mode and Permissions approve eligible requests while protected actions stay manual', async () => {
  const port = await new Promise<number>(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const a = s.address(); const p = typeof a === 'object' && a ? a.port : 0; s.close(() => resolve(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  const env = { ...clean, TASKBOARD_PORT: String(port), TASKBOARD_DIR: tbdir, TASKBOARD_VAULT: vault, TASKBOARD_TMUX_SOCKET: socket, TASKBOARD_MACHINE_NAME: 'urgent-test' };
  let output = '';
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', b => { output += b.toString(); }); child.stderr!.on('data', b => { output += b.toString(); });
  try {
    for (let i = 0; ; i++) {
      if (child.exitCode !== null || i > 150) throw new Error(`the test server did not start\n${output}`);
      try { if ((await fetch(base + '/api/info')).ok) break; } catch { /* the server starts */ }
      await new Promise(r => setTimeout(r, 100));
    }
    const token = readFileSync(join(tbdir, 'token'), 'utf8').trim();
    const controllerToken = readFileSync(join(tbdir, 'mail-controller.token'), 'utf8').trim();
    const as = (actor: 't1' | 't2') => ({ 'content-type': 'application/json', 'x-taskboard-token': token, 'x-tb-task-token': TOKENS[actor] });
    const controller = { 'content-type': 'application/json', 'x-taskboard-token': token, 'x-tb-actor': 'controller', 'x-tb-mail-controller': controllerToken };
    const user = { 'content-type': 'application/json', origin: base };
    const post = async (path: string, body: unknown, headers: Record<string, string>) => {
      const r = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: r.status, data: await r.json().catch(() => ({})) };
    };
    const get = async (path: string, headers: Record<string, string> = {}) => { const r = await fetch(base + path, { headers }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
    const card = async (id: string) => (await get(`/api/approvals/${id}`)).data;
    const settled = async (id: string) => {
      for (let i = 0; i < 100; i++) { const c = await card(id); if (!['pending', 'running'].includes(c.state)) return c; await new Promise(r => setTimeout(r, 50)); }
      return card(id);
    };
    const on = { on: true, reason: 'Fix the outage' };
    const record = join(tbdir, 'urgent', 't1.json');

    // ---------- 1. a task cannot turn urgent mode on, also not for itself and not with a dashboard origin ----------
    assert.equal((await post('/api/tasks/t1/urgent', on, as('t1'))).status, 403, 'the task itself');
    assert.equal((await post('/api/tasks/t2/urgent', on, as('t1'))).status, 403, 'another task');
    assert.equal((await post('/api/tasks/t1/urgent', on, { ...as('t1'), origin: base })).status, 403, 'a task token with the dashboard origin');
    assert.equal((await post('/api/tasks/t1/urgent', on, { 'content-type': 'application/json', 'x-taskboard-token': token })).status, 403, 'the main token without an origin');
    assert.equal((await post('/api/tasks/t1/urgent', on, { ...controller, 'x-tb-mail-controller': 'f'.repeat(64) })).status, 403, 'the controller header without the controller token');
    assert.ok(!existsSync(record), 'urgent mode is off by default');

    // ---------- 2. the controller needs the user's chat message ----------
    let r = await post('/api/tasks/t1/urgent', on, controller);
    assert.equal(r.status, 403); assert.match(r.data.error, /--user-request/);
    r = await post('/api/tasks/t1/urgent', { ...on, userRequest: 'turn on urgent mode for task 1' }, controller);
    assert.equal(r.status, 403, 'words that the user did not write'); assert.match(r.data.error, /not one user message/);
    userSays('turn on urgent mode for 2');
    r = await post('/api/tasks/t1/urgent', { ...on, userRequest: 'turn on urgent mode for 2' }, controller);
    assert.equal(r.status, 403, 'the message names another task'); assert.match(r.data.error, /must name task 1/);
    userSays('urgent mode for task 1 please');
    r = await post('/api/tasks/t1/urgent', { ...on, userRequest: 'urgent mode for task 1 please' }, controller);
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.urgent.by, 'controller');
    assert.equal(JSON.parse(readFileSync(record, 'utf8')).taskId, 't1', 'the guard reads this record');
    assert.equal((await post('/api/tasks/t1/urgent', { on: false }, controller)).data.off, true);
    r = await post('/api/tasks/t1/urgent', { ...on, userRequest: 'urgent mode for task 1 please' }, controller);
    assert.equal(r.status, 403, 'one message turns it on once'); assert.match(r.data.error, /already turned on/);
    assert.equal((await post('/api/tasks/controller/urgent', on, user)).status, 400, 'the controller has no urgent mode');

    // ---------- 3. the user turns it on; a task reads only its own record ----------
    assert.equal((await post('/api/tasks/t1/urgent', { on: true, reason: '' }, user)).status, 400, 'a reason is required');
    r = await post('/api/tasks/t1/urgent', on, user);
    assert.equal(r.status, 200); assert.equal(r.data.urgent.by, 'user');
    assert.equal((await get('/api/tasks/t1/urgent', as('t1'))).data.urgent.reason, 'Fix the outage');
    assert.equal((await get('/api/tasks/t1/urgent', as('t2'))).status, 403);
    assert.equal((await get('/api/tasks')).data.find((t: { id: string }) => t.id === 't1').urgent.by, 'user', 'the dashboard sees it');
    assert.equal((await post('/api/tasks/t1/urgent', { on: false }, as('t1'))).status, 403, 'the task cannot turn it off');

    // ---------- 4. in urgent mode: two permits at once, each approved and run without a user decision ----------
    const p1 = await post('/api/permits', { reason: 'check', steps: [{ command: 'true', cwd: w1 }] }, as('t1'));
    writeFileSync(join(w1, 'age.sh'), 'K=printf\nage=$(( $(date +%s) - $(date +%s) ))\n$K "%s" "$age" > age.txt\n');
    const p2 = await post('/api/permits', { reason: 'check again', steps: [{ command: 'bash age.sh', cwd: w1 }] }, as('t1'));
    assert.equal(p1.status, 202, JSON.stringify(p1.data)); assert.equal(p2.status, 202, JSON.stringify(p2.data));
    for (const p of [p1, p2]) {
      const c = await settled(p.data.permit.approvalId);
      assert.equal(c.state, 'approved', JSON.stringify(c)); assert.equal(c.decidedBy.by, 'urgent');
    }
    assert.match(readFileSync(join(w1, 'age.txt'), 'utf8'), /^-?\d+$/);
    // An urgent supervised run starts without a dashboard decision.
    const marker = join(w1, 'supervised-result.txt');
    writeFileSync(join(w1, 'run_judge.sh'), 'K=(printf "%s\\n")\n"${K[@]}" "urgent supervised run" > supervised-result.txt\n');
    const run = await post('/api/permits/supervised', {
      name: 'urgent-check', reason: 'Check urgent supervised execution', command: 'bash run_judge.sh',
      cwd: w1, risk: 'Writes one test file.',
    }, as('t1'));
    assert.equal(run.status, 202, JSON.stringify(run.data));
    const runCard = await settled(run.data.permit.approvalId);
    assert.equal(runCard.state, 'approved', JSON.stringify(runCard));
    assert.equal(runCard.decidedBy.by, 'urgent');
    let result = await get(`/api/permits/${run.data.permit.id}`, as('t1'));
    for (let i = 0; i < 100 && result.data.state === 'running'; i++) {
      await new Promise(r => setTimeout(r, 50));
      result = await get(`/api/permits/${run.data.permit.id}`, as('t1'));
    }
    assert.equal(result.data.state, 'succeeded', JSON.stringify(result.data));
    assert.equal(result.data.steps[0].exitCode, 0);
    assert.equal(readFileSync(marker, 'utf8'), 'urgent supervised run\n');

    const external = await post('/api/external/request', {
      action: 'deploy', target: 'example@production', covers: { environment: 'production' },
      reason: 'Check the production approval rule', steps: [{ command: 'true', cwd: w1 }],
    }, as('t1'));
    assert.equal(external.status, 202, JSON.stringify(external.data));
    assert.equal((await card(external.data.permit.approvalId)).state, 'pending');
    const withdrawn = await post(`/api/permits/${external.data.permit.id}/withdraw`, { reason: 'Test finished' }, as('t1'));
    assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.data));

    // a merge into local master runs without a click
    writeFileSync(join(w1, 'one.txt'), 'one\n'); git(w1, 'add', '-A'); git(w1, 'commit', '-q', '-m', 'one');
    const m = await post('/api/git/merge-request', {}, as('t1'));
    assert.equal((await settled(m.data.approval.id)).state, 'approved', output);
    assert.equal(git(main, 'show', 'master:one.txt'), 'one');

    // ---------- 5. a task without urgent mode keeps the limits and the cards ----------
    const q1 = await post('/api/permits', { reason: 'check', steps: [{ command: 'true', cwd: w2 }] }, as('t2'));
    assert.equal(q1.status, 202);
    assert.equal((await card(q1.data.permit.approvalId)).state, 'pending', 'the card of t2 waits for the user');
    const q2 = await post('/api/permits', { reason: 'check again', steps: [{ command: 'true', cwd: w2 }] }, as('t2'));
    assert.equal(q2.status, 400); assert.match(q2.data.error, /already has a pending permit/);

    // ---------- 6. the user turns it off: the limits apply again, and the audit log has each event ----------
    r = await post('/api/tasks/t1/urgent', { on: false, reason: 'done' }, user);
    assert.equal(r.data.off, true); assert.ok(!existsSync(record));
    const ordinary = await post('/api/permits', { reason: 'Check the same script', steps: [{ command: 'bash run_judge.sh', cwd: w1 }] }, as('t1'));
    assert.equal(ordinary.status, 400);
    assert.match(ordinary.data.error, /cannot classify.*Urgent mode is off/);
    assert.doesNotMatch(ordinary.data.error, /applies in urgent mode|protected Taskboard operation/);
    writeFileSync(join(w1, 'supervised.sh'), 'printf "ordinary run\\n"\n');
    const p3 = await post('/api/permits/supervised', { name: 'after', reason: 'After urgent mode ends', command: 'bash supervised.sh', cwd: w1, risk: 'Writes one test file.' }, as('t1'));
    assert.equal((await card(p3.data.permit.approvalId)).state, 'pending', 'a card waits again');
    assert.equal((await post('/api/permits', { reason: 'after 2', steps: [{ command: 'true', cwd: w1 }] }, as('t1'))).status, 400);
    const audit = readFileSync(join(tbdir, 'urgent-mode.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(audit.map(a => a.event), ['on', 'off', 'on', 'card', 'card', 'card', 'card', 'off']);
    assert.equal(audit[0].userRequest, 'urgent mode for task 1 please');
    assert.deepEqual(audit.filter(a => a.event === 'card').map(a => a.action), ['permit', 'permit', 'permit', 'git-merge']);
    assert.match(readFileSync(join(vault, 'tasks', 't1', 'log.md'), 'utf8'), /Urgent mode turned on by the user/);

    // Permissions only change through the dashboard. Existing cards stay pending.
    const patch = async (body: unknown, headers = user) => {
      const response = await fetch(base + '/api/info', { method: 'PATCH', headers, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    };
    assert.equal((await patch({ allTaskCommunication: true })).status, 200);
    const document = { from: 't1', to: 't2', name: 'status.md' };
    const outbox = join(vault, 'tasks', 't1', 'outbox');
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, document.name), '# Status\n');
    const claims = Array.from({ length: 30 }, () => JSON.stringify({
      at: new Date().toISOString(), event: 'claimed', from: 't1', to: 't2', kind: 'document',
    }));
    writeFileSync(join(tbdir, 'all-task-communication.jsonl'), claims.join('\n') + '\n');
    const limited = await post('/api/docs/send', document, as('t1'));
    assert.equal(limited.status, 429);
    assert.match(limited.data.error, /Document rate limit.*Urgent mode is off.*#2/);
    assert.equal((await post('/api/tasks/t1/urgent', on, user)).status, 200);
    const sent = await post('/api/docs/send', document, as('t1'));
    assert.equal(sent.status, 202, JSON.stringify(sent.data));
    assert.equal((await settled(sent.data.approval.id)).decidedBy.by, 'urgent');
    assert.equal((await post('/api/tasks/t1/urgent', { on: false }, user)).status, 200);

    assert.ok(Object.values((await get('/api/info')).data.settings.permissionAutoApprove).every(on => on === false));
    assert.equal((await patch({ permissionAutoApprove: { permit: true } }, { ...as('t1'), origin: base })).status, 403);
    for (const type of ['rollback', 'tool-refusal', 'pending:choice'])
      assert.equal((await patch({ permissionAutoApprove: { [type]: true } })).status, 400, type);
    assert.equal((await patch({ permissionAutoApprove: { permit: 'true' } })).status, 400);
    assert.equal((await patch({ permissionAutoApprove: { permit: true }, permitRequestLimits: { enabled: false } })).status, 200);
    assert.equal((await card(p3.data.permit.approvalId)).state, 'pending');
    assert.equal((await card(q1.data.permit.approvalId)).state, 'pending');
    assert.equal(JSON.parse(readFileSync(join(tbdir, 'machine.json'), 'utf8')).permissionAutoApprove.permit, true);
    await post(`/api/approvals/${p3.data.permit.approvalId}/deny`, {}, user);
    const automatic = await post('/api/permits', { reason: 'Permissions check', steps: [{ command: 'true', cwd: w1 }] }, as('t1'));
    assert.equal(automatic.status, 202, JSON.stringify(automatic.data));
    const automaticCard = await settled(automatic.data.permit.approvalId);
    assert.equal(automaticCard.state, 'approved');
    assert.equal(automaticCard.decidedBy.by, 'permissions');
    assert.equal((await get(`/api/permits/${automatic.data.permit.id}`, as('t1'))).data.approvedBy, 'permissions');
    const supervised = await post('/api/permits/supervised', { name: 'permissions', reason: 'Permissions supervised check', command: 'bash supervised.sh', cwd: w1, risk: 'Writes one test file.' }, as('t1'));
    assert.equal(supervised.status, 202, JSON.stringify(supervised.data));
    assert.equal((await settled(supervised.data.permit.approvalId)).decidedBy.by, 'permissions');
    assert.equal((await get(`/api/permits/${supervised.data.permit.id}`, as('t1'))).data.approvedBy, 'permissions');
    for (let i = 0; i < 100 && (await get(`/api/permits/${supervised.data.permit.id}`, as('t1'))).data.state === 'running'; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal((await get(`/api/permits/${supervised.data.permit.id}`, as('t1'))).data.state, 'succeeded');
    const decisions = readFileSync(join(tbdir, 'approval-decisions.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(decisions.filter(row => row.card === automaticCard.id && row.actor === 't1' && row.permissionType === 'permit' && row.by === 'permissions').length, 1);
    assert.match(readFileSync(join(vault, 'tasks', 't1', 'log.md'), 'utf8'), new RegExp(`Auto-approved permit card ${automaticCard.id} for task #1`));
    assert.equal((await patch({ permissionAutoApprove: { permit: false } })).status, 200);
    // Request validation still rejects protected commands even when the permit switch is on.
    assert.equal((await patch({ permissionAutoApprove: { permit: true } })).status, 200);
    for (const command of ['git push --force origin task/t1', 'gh pr create', 'gh pr merge 42', 'pnpm rollback', 'tb restart'])
      assert.equal((await post('/api/permits', { reason: 'Forbidden operation', steps: [{ command, cwd: w1 }] }, as('t1'))).status, 400, command);
    const release = await post('/api/permits', { reason: 'Release needs its own card', steps: [{ command: 'pnpm release', cwd: w1 }] }, as('t1'));
    assert.equal(release.status, 202);
    assert.equal(release.data.approval.action, 'release');
    assert.equal((await card(release.data.approval.id)).state, 'pending');
    const reference = join(root, 'reference');
    mkdirSync(reference);
    assert.equal((await patch({ permissionAutoApprove: { scope: true } })).status, 200);
    const scope = await post('/api/scope/request', { kind: 'read', path: reference, reason: 'Read reference files' }, as('t1'));
    assert.equal(scope.status, 202, JSON.stringify(scope.data));
    const scopeCard = await settled(scope.data.approval.id);
    assert.equal(scopeCard.state, 'approved', JSON.stringify(scopeCard));
    assert.equal(scopeCard.decidedBy.by, 'permissions');
    assert.ok((await get('/api/scope', as('t1'))).data.scopes.some((entry: { path: string }) => entry.path === reference));
  } finally {
    await new Promise<void>(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', () => resolve()); child.kill(); });
    spawnSync('tmux', ['-L', socket, 'kill-server']);
  }
});
