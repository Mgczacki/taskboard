import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
// Task 537, Items A and B on a test Taskboard server with its own port, folders and tmux socket. The tasks have no
// running agent, so a typed input waits in the message queue of the task: the test reads the queue. Nothing here uses
// the real Taskboard. The rules themselves are in tests/controller-input.test.ts.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-ctl-input-srv-')));
const tbdir = join(root, 'tbdir'), vault = join(root, 'vault'), workspace = join(root, 'workspace');
for (const d of [tbdir, join(vault, 'tasks'), workspace]) mkdirSync(d, { recursive: true });
const socket = resources.socket(`tb-ctl-input-${process.pid}`);
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TASK_|TB_|TASKBOARD_)/.test(k))) as NodeJS.ProcessEnv;
const taskNote = (f: Record<string, string | number | boolean>) => writeFileSync(join(vault, 'tasks', `${f.id}.md`),
  `---\n${Object.entries({ created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z', statusAt: '2026-01-01T00:00:00.000Z', ...f }).map(([k, v]) => `${k}: ${typeof v === 'string' ? JSON.stringify(v) : v}`).join('\n')}\n---\n# ${f.title}\n`);
const account = { id: 'claude-test', agent: 'claude', name: 'claude', dir: join(root, 'accounts', 'claude'), isDefault: false, maxParallel: 8, created: new Date().toISOString() };
mkdirSync(account.dir, { recursive: true });
writeFileSync(join(tbdir, 'accounts.json'), JSON.stringify([account]));
taskNote({ id: 'work', num: 4, title: 'Research', agent: 'claude', account: 'claude-test', status: 'idle', cwd: workspace, folder: workspace, session: 'task-4' });
mkdirSync(join(vault, 'tasks', 'work'), { recursive: true });
const transcript = join(root, 'controller.jsonl');
writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'What waits on me?' } }) + '\n');
const userSays = (text: string, origin: unknown = { kind: 'human' }) => writeFileSync(transcript, JSON.stringify({ type: 'user', origin, message: { content: text } }) + '\n', { flag: 'a' });
taskNote({ id: 'controller', num: 0, title: 'Controller', agent: 'claude', role: 'controller', status: 'idle', cwd: workspace, folder: workspace, session: 'controller', transcript });
writeFileSync(join(tbdir, 'machine.json'), JSON.stringify({ name: 'ctl-input-test', controller: { autostart: false, remoteControl: false } }));

test('the controller types the user\'s exact input only when Settings allows it, once, and logs it', { timeout: 120_000 }, async () => {
  const port = await new Promise<number>(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const a = s.address(); const p = typeof a === 'object' && a ? a.port : 0; s.close(() => resolve(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  const env = { ...clean, TASKBOARD_PORT: String(port), TASKBOARD_DIR: tbdir, TASKBOARD_VAULT: vault, TASKBOARD_TMUX_SOCKET: socket, TASKBOARD_MACHINE_NAME: 'ctl-input-test' };
  let output = '';
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', b => { output += b.toString(); }); child.stderr!.on('data', b => { output += b.toString(); });
  try {
    let up = false;
    for (let i = 0; i < 150 && !up; i++) { try { up = (await fetch(base + '/api/info')).ok; } catch { /* the server starts */ } if (!up) await new Promise(r => setTimeout(r, 100)); }
    assert.ok(up, output);
    const token = readFileSync(join(tbdir, 'token'), 'utf8').trim();
    const controllerToken = readFileSync(join(tbdir, 'mail-controller.token'), 'utf8').trim();
    const taskToken = readFileSync(join(tbdir, 'task-tokens', 'work'), 'utf8').trim();
    const user = { 'content-type': 'application/json', origin: base };
    const patch = async (body: unknown) => { const r = await fetch(base + '/api/info', { method: 'PATCH', headers: user, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
    const tb = (args: string[], actor: string) => new Promise<{ code: number | null; out: string }>(resolve => {
      const p = spawn(process.execPath, ['bin/tb', ...args], { cwd: process.cwd(), env: { ...clean, TB_URL: base, TB_TOKEN_FILE: join(tbdir, 'token'), TASK_ID: actor,
        ...(actor === 'controller' ? { TB_MAIL_CONTROLLER_TOKEN: controllerToken } : { TB_TASK_TOKEN: taskToken }) }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; p.stdout.on('data', b => { out += b; }); p.stderr.on('data', b => { out += b; }); p.on('close', code => resolve({ code, out }));
    });
    const queued = () => { try { return readFileSync(join(vault, 'tasks', 'work', 'message-queue.json'), 'utf8'); } catch { return ''; } };
    const audit = () => existsSync(join(tbdir, 'controller-input.jsonl')) ? readFileSync(join(tbdir, 'controller-input.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];

    // ---------- 1. off by default: nothing is typed ----------
    userSays('input 4 ! echo hello');
    let r = await tb(['input', 'input 4 ! echo hello'], 'controller');
    assert.equal(r.code, 1, r.out); assert.match(r.out, /is off/);
    assert.equal((await (await fetch(base + '/api/info')).json()).settings.permissions.controllerTypesUserInput, false);

    // ---------- 2. only the dashboard turns it on, after the confirm step ----------
    const agentPatch = await fetch(base + '/api/info', { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-taskboard-token': token, 'x-tb-actor': 'controller', 'x-tb-mail-controller': controllerToken }, body: JSON.stringify({ controllerTypesUserInput: true, confirmLowerControl: true }) });
    assert.equal(agentPatch.status, 403);
    assert.equal((await patch({ controllerTypesUserInput: true })).status, 400);
    assert.equal((await patch({ controllerTypesUserInput: true, confirmLowerControl: true })).status, 200);

    // ---------- 3. a task cannot use the route ----------
    r = await tb(['input', 'input 4 ! echo hello'], 'work');
    assert.equal(r.code, 1); assert.match(r.out, /Only the controller/);

    // ---------- 4. words that the user did not write, or that came from another session, are refused ----------
    r = await tb(['input', 'input 4 ! echo bye'], 'controller');
    assert.equal(r.code, 1); assert.match(r.out, /not one whole message of the user/);
    userSays('input 4 ! echo peer', { kind: 'peer', from: 'uds:/tmp/x.sock' });
    r = await tb(['input', 'input 4 ! echo peer'], 'controller');
    assert.equal(r.code, 1); assert.match(r.out, /not one whole message of the user/);

    // ---------- 5. the user's message types once, exactly ----------
    r = await tb(['input', 'input 4 ! echo hello'], 'controller');
    assert.equal(r.code, 0, r.out + output); assert.match(r.out, /into #4: ! echo hello/);
    assert.match(queued(), /! echo hello/);
    r = await tb(['input', 'input 4 ! echo hello'], 'controller');
    assert.equal(r.code, 1); assert.match(r.out, /used already/);

    // ---------- 6. protected text needs CONFIRM from the user ----------
    userSays('input 4 ! P=pnpm; $P rollback');
    r = await tb(['input', 'input 4 ! P=pnpm; $P rollback'], 'controller');
    assert.equal(r.code, 1); assert.match(r.out, /guard of this task refuses.*CONFIRM/s);
    userSays('input 4 /compact');
    r = await tb(['input', 'input 4 /compact'], 'controller');
    assert.equal(r.code, 0, r.out);

    // ---------- 7. the log has each attempt with the exact text, and the task log names it ----------
    const rows = audit();
    assert.deepEqual(rows.filter(x => /^(typed|queued)/.test(x.result)).map(x => x.text), ['! echo hello', '/compact']);
    assert.ok(rows.some(x => x.text === '! P=pnpm; $P rollback' && /^refused/.test(x.result)));
    assert.ok(rows.every(x => x.at && x.userRequest));
    assert.match(readFileSync(join(vault, 'tasks', 'work', 'log.md'), 'utf8'), /The controller typed the user's input: "! echo hello"/);

    // ---------- 8. Item A: the switch, and tb board shows muted notices ----------
    assert.equal((await patch({ muteNoActionNotices: true })).status, 200);
    writeFileSync(join(tbdir, 'muted-notices.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind: 'delivery wait', num: 4, text: 'One message waits for #4.' }) + '\n');
    const board = await (await fetch(base + '/api/muted-notices', { headers: { 'x-taskboard-token': token } })).json();
    assert.equal(board.on, true); assert.equal(board.day, 1); assert.deepEqual(board.byKind, { 'delivery wait': 1 });
  } finally {
    await new Promise<void>(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', () => resolve()); child.kill(); });
    spawnSync('tmux', ['-L', socket, 'kill-server']);
  }
});
