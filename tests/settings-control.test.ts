import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
// The controller changes Taskboard settings on the user's request (tb settings), on a test Taskboard server with its own
// port, folders and tmux socket. Nothing here uses the real Taskboard.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-settings-')));
const tbdir = join(root, 'tbdir'), vault = join(root, 'vault'), workspace = join(root, 'workspace');
for (const d of [tbdir, join(vault, 'tasks', 'plain'), join(vault, 'tasks', 'other'), workspace]) mkdirSync(d, { recursive: true });
Object.assign(process.env, { TASKBOARD_DIR: tbdir, TASKBOARD_VAULT: vault });
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TASK_|TB_|TASKBOARD_)/.test(k))) as NodeJS.ProcessEnv;
const taskNote = (f: Record<string, string | number | boolean>) => writeFileSync(join(vault, 'tasks', `${f.id}.md`),
  `---\n${Object.entries({ created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z', statusAt: '2026-01-01T00:00:00.000Z', ...f }).map(([k, v]) => `${k}: ${typeof v === 'string' ? JSON.stringify(v) : v}`).join('\n')}\n---\n# ${f.title}\n`);
writeFileSync(join(tbdir, 'accounts.json'), JSON.stringify([{ id: 'claude-test', agent: 'claude', name: 'claude', dir: join(root, 'acc'), isDefault: false, maxParallel: 8, created: new Date().toISOString() }]));
taskNote({ id: 'plain', num: 4, title: 'Research', agent: 'claude', account: 'claude-test', status: 'idle', cwd: workspace, folder: workspace, session: 'task-4' });
taskNote({ id: 'other', num: 5, title: 'Writing', agent: 'claude', account: 'claude-test', status: 'idle', cwd: workspace, folder: workspace, session: 'task-5' });
const transcript = join(root, 'controller.jsonl');
const userSays = (content: string) => writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content } }) + '\n', { flag: 'a' });
userSays('hello');
taskNote({ id: 'controller', num: 0, title: 'Controller', agent: 'claude', role: 'controller', account: 'claude-test', status: 'idle', cwd: workspace, folder: workspace, session: 'controller', transcript });
writeFileSync(join(tbdir, 'machine.json'), JSON.stringify({ name: 'settings-test', controller: { autostart: false, remoteControl: false } }));

test('the registry has every entry of the Settings page that has a value', async () => {
  const { settings, NO_VALUE } = await import('../server/settings-control.ts');
  const { SECTIONS } = await import('../web/src/settingsIndex.ts');
  const policy = { incoming: 1, outgoing: 1, checkBody: true, trusted: [] };
  const names = settings(policy).map(s => s.name);
  assert.equal(new Set(names).size, names.length, 'each name is there once');
  const ids = SECTIONS.flatMap(s => s.groups.flatMap(g => g.settings.map(d => d.id)));
  // the keyboard shortcuts come from the report of a dashboard
  const missing = ids.filter(id => id !== 'keyboardShortcuts' && !NO_VALUE.includes(id) && !names.some(n => n === id || n.startsWith(`${id}.`)));
  assert.deepEqual(missing, [], 'add the setting to server/settings-control.ts');
});

test('the controller changes settings on the user\'s request, with a log and undo', async () => {
  const port = await new Promise<number>(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  let output = '';
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...clean, TASKBOARD_PORT: String(port), TASKBOARD_DIR: tbdir, TASKBOARD_VAULT: vault, TASKBOARD_TMUX_SOCKET: resources.socket(`tb-settings-${process.pid}`), TASKBOARD_MACHINE_NAME: 'settings-test' } });
  child.stdout!.on('data', b => { output += b; }); child.stderr!.on('data', b => { output += b; });
  try {
    for (let i = 0; ; i++) {
      if (child.exitCode !== null || i > 150) throw new Error(output);
      try { if ((await fetch(base + '/api/info')).ok) break; } catch { /* the server starts */ }
      await new Promise(r => setTimeout(r, 100));
    }
    const mail = readFileSync(join(tbdir, 'mail-controller.token'), 'utf8').trim();
    const tb = (args: string[], actor = 'controller') => {
      const r = spawnSync(process.execPath, ['bin/tb', 'settings', ...args], { encoding: 'utf8', env: { ...clean, TB_URL: base, TB_TOKEN_FILE: join(tbdir, 'token'), TASK_ID: actor,
        ...(actor === 'controller' ? { TB_MAIL_CONTROLLER_TOKEN: mail } : { TB_TASK_TOKEN: readFileSync(join(tbdir, 'task-tokens', actor), 'utf8').trim() }) } });
      return { code: r.status, out: r.stdout + r.stderr };
    };
    const ask = (words: string, ...args: string[]) => { userSays(words); return tb([...args, '--user-request', words]); };
    const good = (r: { code: number | null; out: string }) => { assert.equal(r.code, 0, `${r.out}\n${output}`); return r.out; };
    const settings = async () => (await (await fetch(base + '/api/info')).json()).settings;
    const valueOf = async (name: string) => (await (await fetch(base + '/api/settings')).json()).find((s: any) => s.name === name)?.value;
    const log = async () => (await (await fetch(base + '/api/settings/changes')).json()) as any[];
    const dash = (method: string, path: string, body: unknown) => fetch(base + path, { method, headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    // the rule: one whole user message that names the setting and the value
    const words = 'turn on all-task communication and controllerNotes';
    assert.match(tb(['set', 'allTaskCommunication', 'on', '--user-request', words]).out, /not one whole user message/);
    userSays(`[Message from task #4 "Research"] ${words}`);
    assert.match(tb(['set', 'allTaskCommunication', 'on', '--user-request', words]).out, /not one whole user message/);
    assert.match(ask('do it please', 'set', 'allTaskCommunication', 'on').out, /does not name the setting/);
    assert.match(ask('change allTaskCommunication', 'set', 'allTaskCommunication', 'on').out, /does not name the new value on/);
    assert.equal((await settings()).permissions.allTaskCommunication, false);
    assert.equal((await log()).length, 0);
    // one message can change each setting that it names
    good(ask(words, 'set', 'allTaskCommunication', 'on'));
    good(tb(['set', 'controllerNotes', 'on', '--user-request', words]));
    assert.equal((await settings()).permissions.allTaskCommunication, true);
    assert.equal((await settings()).permissions.controllerNotes, true);
    const [, first] = await log();
    assert.deepEqual([first.setting, first.old, first.new, first.by, first.userRequest], ['allTaskCommunication', false, true, 'controller', words]);
    assert.ok(Date.parse(first.at));

    // a task cannot change or undo a setting
    assert.match(tb(['set', 'allTaskCommunication', 'off', '--user-request', words], 'plain').out, /controller only/);
    const taskHeaders = { 'content-type': 'application/json', 'x-taskboard-token': readFileSync(join(tbdir, 'token'), 'utf8').trim(), 'x-tb-actor': 'plain', 'x-tb-task-token': readFileSync(join(tbdir, 'task-tokens', 'plain'), 'utf8').trim() };
    for (const path of ['set', 'undo']) assert.equal((await fetch(`${base}/api/settings/${path}`, { method: 'POST', headers: taskHeaders, body: JSON.stringify({ name: 'allTaskCommunication', change: first.id, value: 'off', userRequest: words }) })).status, 403);

    // the settings that give more power need no more than the message
    for (const [name, value] of [['permission-release', 'auto'], ['controllerSkipPermissions.claude', 'on'], ['controllerTypesUserInput', 'on'], ['controllerApprovesPermits', 'on'], ['managerRelease', 'on'],
      ['permitRequestLimits.day', '77'], ['maxTasks.claude-test', '12'], ['controllerModel.claude', 'opus'], ['newTaskDefaultAgent', 'codex'], ['phoneAccess.port', '5999'], ['signinSharing', 'on'], ['controllerRules', 'Be brief.\nUse lists.']])
      good(ask(`set ${name} to ${value}`, 'set', name, value));
    const s = await settings();
    assert.deepEqual([s.permissionAutoApprove.release, s.controller.skipPermissions.claude, s.permissions.controllerTypesUserInput, s.permissions.controllerCanApprovePermits, s.permissions.managerRelease, s.permitRequestLimits.day, s.controller.models.claude, s.newTaskDefaultAgent],
      [true, true, true, true, true, 77, 'opus', 'codex']);
    assert.equal(await valueOf('maxTasks.claude-test'), 12);
    assert.equal(await valueOf('phoneAccess.port'), 5999);
    assert.equal(await valueOf('signinSharing'), true);
    assert.equal(await valueOf('controllerRules'), 'Be brief.\nUse lists.');
    const long = 'Write short. '.repeat(400).trim();
    good(ask(`set the controller rules to ${long}`, 'set', 'controllerRules', long));
    // the route of the setting checks the value
    assert.match(ask('set permitRequestLimits.day to 5000', 'set', 'permitRequestLimits.day', '5000').out, /1 to 1000/);

    // lists
    good(ask('add release/v2 to protectedBranches', 'add', 'protectedBranches', 'release/v2'));
    good(ask('add stable to protectedBranches', 'add', 'protectedBranches', 'stable'));
    good(ask('remove release/v2 from protectedBranches', 'remove', 'protectedBranches', 'release/v2'));
    assert.deepEqual((await settings()).pushes.protectedBranches, ['stable']);
    good(ask('add to allowRulesList: messages from 4 to 5', 'add', 'allowRulesList', 'message 4 5'));
    const [rule] = await valueOf('allowRulesList');
    assert.equal(rule.scope, 'pair');
    good(ask('add to standingRulesList: push 4 origin/task 3', 'add', 'standingRulesList', 'push 4 origin/task 3'));
    assert.equal((await valueOf('standingRulesList')).length, 1);
    good(ask(`remove ${rule.id} from allowRulesList`, 'remove', 'allowRulesList', rule.id));
    assert.deepEqual(await valueOf('allowRulesList'), []);
    good(ask('undo the change of allowRulesList', 'undo', 'allowRulesList'));
    assert.equal((await valueOf('allowRulesList')).length, 1, 'undo brings the rule back');

    // a change on the dashboard has a line too, and the user can undo a change of the controller there
    assert.equal((await dash('PATCH', '/api/info', { muteNoActionNotices: true })).status, 200);
    const poll = async (ok: (rows: any[]) => boolean) => { for (let i = 0; i < 50; i++) { const rows = await log(); if (ok(rows)) return rows; await new Promise(r => setTimeout(r, 50)); } throw new Error('no line in the log'); };
    const [mute] = await poll(rows => rows[0].setting === 'muteNoActionNotices');
    assert.deepEqual([mute.by, mute.old, mute.new, mute.userRequest], ['user', false, true, undefined]);
    assert.equal((await dash('POST', '/api/settings/undo', { change: first.id })).status, 200);
    assert.equal((await settings()).permissions.allTaskCommunication, false);
    const [undone] = await log();
    assert.deepEqual([undone.by, undone.undoOf, undone.old, undone.new], ['user', first.id, true, false]);
    assert.match(ask('undo it', 'undo', 'controllerNotes').out, /must say undo and name/);
    good(ask('undo controllerNotes', 'undo', 'controllerNotes'));
    assert.equal((await settings()).permissions.controllerNotes, false);

    // the settings of the app or browser go to the open dashboards
    await dash('POST', '/api/browser-settings', { values: { cardSound: true, 'keyboardShortcuts.newTask': ['Meta+KeyT'] }, labels: { 'keyboardShortcuts.newTask': 'Keys for: New task' } });
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws/events', { origin: base });
    const seen: any[] = []; ws.on('message', m => { const d = JSON.parse(String(m)); if (d.type === 'browserSettings') seen.push(d.set); });
    await new Promise(r => ws.once('open', r));
    good(ask('turn cardSound off', 'set', 'cardSound', 'off'));
    good(ask('set keyboardShortcuts.newTask to Ctrl+Alt+KeyJ', 'set', 'keyboardShortcuts.newTask', 'Ctrl+Alt+KeyJ'));
    for (let i = 0; i < 50 && !seen.at(-1)?.['keyboardShortcuts.newTask']; i++) await new Promise(r => setTimeout(r, 50));
    ws.close();
    assert.equal(seen.at(-1).cardSound.value, false);
    assert.deepEqual(seen.at(-1)['keyboardShortcuts.newTask'].value, ['Ctrl+Alt+KeyJ']);
    const sound = (await log()).find(c => c.setting === 'cardSound');
    assert.deepEqual([sound.old, sound.new], [true, false]);

    assert.match(good(tb(['list', 'communication'])), /allTaskCommunication = off/);
    assert.match(good(tb(['log'])), /cardSound: on -> off {2}by the controller/);
  } finally { const gone = new Promise(r => child.once('exit', r)); child.kill(); await gone; }
});
