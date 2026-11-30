import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('../server/hooks/guard.mjs', import.meta.url));

// A group manager requests a Taskboard release (server/manager-release.ts). Settings > Approvals > Group managers
// (permissions.managerRelease) is off by default. Only the user approves the card on the dashboard. The guard then admits
// one release command, and still refuses rollback and stopping the server.
test('a group manager may request a release only with the setting on, and only the user approves it', { timeout: 120000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-manager-release-')));
  const dir = join(root, 'state'), vault = join(root, 'vault'), work = join(root, 'work'), bin = join(root, 'bin');
  for (const path of [dir, join(vault, 'tasks'), join(vault, 'groups'), work, bin]) mkdirSync(path, { recursive: true });
  const socket = resources.socket(`tb-manager-release-${process.pid}`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TASK_|TB_|TASKBOARD_)/.test(key))) as NodeJS.ProcessEnv;
  const agent = join(bin, 'claude');
  writeFileSync(agent, '#!/bin/sh\n[ "$1" = auth ] && { echo \'{"loggedIn":true,"email":"test@example.invalid"}\'; exit 0; }\nexec sleep 600\n');
  chmodSync(agent, 0o755);
  const accountDir = join(root, 'account'); mkdirSync(accountDir);
  writeFileSync(join(dir, 'accounts.json'), JSON.stringify([{ id: 'claude-test', agent: 'claude', name: 'Claude test', dir: accountDir, maxParallel: 20, created: new Date().toISOString() }]));
  writeFileSync(join(dir, 'machine.json'), JSON.stringify({ name: 'manager-release-test', controller: { autostart: false, remoteControl: false }, permissions: { controllerNeedsApproval: false, agentsNeedApproval: false, trustWorkspaces: false, autoReview: false } }));
  const time = new Date().toISOString();
  const ids = ['manager', 'member', 'controller'];
  const tmux = (...args: string[]) => spawnSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' });
  ids.forEach((id, i) => {
    writeFileSync(join(vault, 'tasks', `${id}.md`), `---\nid: ${id}\nnum: ${i + 1}\ntitle: Task ${id}\nagent: claude\naccount: claude-test\nstatus: idle\n${id === 'controller' ? 'role: controller\n' : ''}cwd: ${JSON.stringify(work)}\nfolder: ${JSON.stringify(work)}\nsession: ${id}-session\ncreated: ${time}\nupdated: ${time}\nstatusAt: ${time}\n---\n${id}\n`);
    mkdirSync(join(vault, 'tasks', id));
    assert.equal(tmux('new-session', '-d', '-s', `${id}-session`, 'sleep 600').status, 0);
  });
  // delegation of release cards is on with its dangerous switch, so only the manager release rule stops the manager
  writeFileSync(join(vault, 'groups', 'tb.md'), `---\nid: tb\nname: Taskboard\ncolor: '#58a6ff'\ntasks:\n  - manager\n  - member\ncreated: ${JSON.stringify(time)}\nmanager: manager\nmanagerPreset: create\ndelegation:\n  enabled: true\n  kinds: [release]\n  dangerous: [release]\n---\n# Taskboard\n`);
  const port = await new Promise<number>(resolve => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const address = server.address(); server.close(() => resolve(typeof address === 'object' && address ? address.port : 0)); }); });
  const url = `http://127.0.0.1:${port}`;
  const env = { ...clean, PATH: `${bin}:${process.env.PATH}`, TASKBOARD_PORT: String(port), TASKBOARD_DIR: dir, TASKBOARD_VAULT: vault, TASKBOARD_TMUX_SOCKET: socket, TASKBOARD_MACHINE_NAME: 'manager-release-test' };
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; server.stdout.on('data', data => output += data); server.stderr.on('data', data => output += data);
  try {
    let ready = false;
    for (let i = 0; i < 150; i++) { try { ready = (await fetch(url + '/api/info')).ok; } catch { /* starting */ } if (ready) break; await new Promise(resolve => setTimeout(resolve, 100)); }
    assert.ok(ready, output);
    const tokens = JSON.parse(readFileSync(join(dir, 'task-tokens.json'), 'utf8')) as Record<string, string>;
    const token = readFileSync(join(dir, 'token'), 'utf8').trim();
    // the dashboard: Taskboard's own origin, no token and no task identity
    const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(url + path, { method, headers: { 'content-type': 'application/json', origin: url, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text(); let data: any; try { data = JSON.parse(text); } catch { data = text; }
      return { status: response.status, data };
    };
    // a task, as tb sends it: the token and the task identity, no origin
    const asTask = (method: string, path: string, body: unknown, id: string) =>
      request(method, path, body, { origin: '', 'x-taskboard-token': token, 'x-tb-actor': id, 'x-tb-task-token': tokens[id] || '' });
    const decisions = () => existsSync(join(dir, 'approval-decisions.jsonl'))
      ? readFileSync(join(dir, 'approval-decisions.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const taskLog = (id: string) => { const f = join(vault, 'tasks', id, 'log.md'); return existsSync(f) ? readFileSync(f, 'utf8') : ''; };
    const permitFile = (id: string) => join(dir, 'release-permits', `${id}.json`);
    // the guard as Claude Code runs it for task `id`: '' when it admits the command, else its reason
    const runGuard = (command: string, id: string) => {
      const result = spawnSync(process.execPath, [guard], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8',
        env: { ...clean, TASKBOARD_DIR: dir, TASK_ID: id, TASKBOARD_TMUX_SOCKET: socket } });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason as string : '';
    };

    // the setting is off by default: the manager gets no card, and the refusal is recorded
    assert.equal((await request('GET', '/api/info')).data.settings.permissions.managerRelease, false);
    const off = await asTask('POST', '/api/release/request', { ref: 'master' }, 'manager');
    assert.equal(off.status, 403, JSON.stringify(off.data));
    assert.match(off.data.error, /A group manager cannot request a release\. Settings > Approvals > Group managers/);
    // the other path to a release card (tb permit request for pnpm release) follows the same rule
    const offPermit = await asTask('POST', '/api/permits', { reason: 'release', steps: [{ command: 'pnpm release --ref master', cwd: work }] }, 'manager');
    assert.equal(offPermit.status, 403, JSON.stringify(offPermit.data));
    assert.equal((await request('GET', '/api/approvals')).data.filter((c: any) => c.action === 'release').length, 0);
    assert.ok(decisions().some(x => x.event === 'manager-release-refused' && x.actor === 'manager' && x.ref === 'master'));
    assert.match(taskLog('manager'), /refused a release request for `pnpm release --ref master` from this group manager/);

    // only the dashboard turns it on, after the confirm step
    assert.equal((await asTask('PATCH', '/api/info', { managerRelease: true }, 'manager')).status, 403);
    assert.equal((await request('PATCH', '/api/info', { managerRelease: true })).status, 400);
    assert.equal((await request('PATCH', '/api/info', { managerRelease: true, confirmLowerControl: true })).data.settings.permissions.managerRelease, true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8')).permissions.managerRelease, true);
    // Permissions auto-approve for release cards is on too: it must not approve a manager's card
    assert.equal((await request('PATCH', '/api/info', { permissionAutoApprove: { release: true } })).status, 200);

    // the manager without an approval: the guard refuses the release command
    assert.match(runGuard('pnpm release --ref master', 'manager'), /has no release approval/);

    const asked = await asTask('POST', '/api/release/request', { ref: 'master' }, 'manager');
    assert.equal(asked.status, 202, JSON.stringify(asked.data));
    const card = asked.data.approval;
    assert.equal(card.action, 'release'); assert.equal(card.actor, 'manager');
    assert.deepEqual(card.payload, { ref: 'master', managerRelease: { groups: ['tb'], groupNames: ['Taskboard'] } });
    assert.match(card.detail, /\(manager of group Taskboard\)[\s\S]*Command: pnpm release --ref master[\s\S]*Only you decide this card/);
    assert.ok(decisions().some(x => x.event === 'manager-release-request' && x.card === card.id));
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal((await request('GET', '/api/approvals')).data.find((c: any) => c.id === card.id).state, 'pending', 'Permissions auto-approve must not decide it');
    assert.equal(existsSync(permitFile('manager')), false);
    // the card is still unapproved: the guard refuses
    assert.match(runGuard('pnpm release --ref master', 'manager'), /has no release approval/);

    // nobody but the user decides it: a task with the token, the manager through delegation, the controller, a plan
    assert.equal((await asTask('POST', `/api/approvals/${card.id}/approve`, {}, 'manager')).status, 403);
    assert.equal((await request('POST', `/api/approvals/${card.id}/approve`, {}, { origin: '', 'x-taskboard-token': token })).status, 403);
    const delegated = await asTask('POST', `/api/manager/tb/cards/${card.id}/decide`, { approve: true }, 'manager');
    assert.equal(delegated.status, 403); assert.match(delegated.data.error, /cannot decide its own task/);
    const listed = (await request('GET', '/api/controller/approvals')).data.cards.find((c: any) => c.id === card.id);
    assert.match(listed.userOnly, /A group manager asked for this release\. Only the user decides this card/);
    const plan = await asTask('POST', '/api/plan/request', { title: 'approve plan', steps: [{ card: card.id }] }, 'member');
    assert.equal(plan.status, 403, JSON.stringify(plan.data));
    assert.equal(existsSync(permitFile('manager')), false);

    // the user approves on the dashboard: the permit records the group, and both logs record it
    const approved = await request('POST', `/api/approvals/${card.id}/approve`, {});
    assert.equal(approved.data.state, 'approved', JSON.stringify(approved.data));
    const permit = JSON.parse(readFileSync(permitFile('manager'), 'utf8'));
    assert.equal(permit.ref, 'master'); assert.deepEqual(permit.managerGroups, ['tb']);
    assert.ok(decisions().some(x => x.event === 'approve' && x.card === card.id && x.by === 'user'));
    assert.ok(decisions().some(x => x.event === 'manager-release-permit' && x.card === card.id));
    assert.match(taskLog('manager'), /The user approved release card/);

    // a non-manager of the same group cannot use the manager's approval
    assert.match(runGuard('pnpm release --ref master', 'member'), /has no release approval/);
    // rollback and stopping the server stay refused for the manager, and they do not use the permit
    assert.match(runGuard('pnpm rollback', 'manager'), /rollback needs the user/);
    assert.match(runGuard('pnpm stop', 'manager'), /only the user stops the running Taskboard server/);
    assert.match(runGuard(`kill $(cat ${join(dir, 'server.pid')})`, 'manager'), /real Taskboard server/);
    assert.equal(existsSync(permitFile('manager')), true);
    // another ref is refused, then the approved command runs once and the run is recorded
    assert.match(runGuard('pnpm release', 'manager'), /the user approved `pnpm release --ref master`/);
    assert.equal(runGuard('pnpm release --ref master', 'manager'), '');
    assert.equal(existsSync(permitFile('manager')), false);
    assert.ok(decisions().some(x => x.event === 'manager-release-run' && x.actor === 'manager' && x.ref === 'master' && x.by === 'guard'));
    assert.match(runGuard('pnpm release --ref master', 'manager'), /has no release approval/);

    // the controller still cannot request a release
    assert.equal((await request('POST', '/api/release/request', {}, { origin: '', 'x-taskboard-token': token, 'x-tb-actor': 'controller' })).status, 403);

    // the setting goes off while a card waits: the approval writes no permit
    const second = (await asTask('POST', '/api/release/request', {}, 'manager')).data.approval;
    assert.equal((await request('PATCH', '/api/info', { managerRelease: false })).data.settings.permissions.managerRelease, false);
    const late = await request('POST', `/api/approvals/${second.id}/approve`, {});
    assert.match(String(late.data.staleFacts || late.data.result), /manager releases is now off/, JSON.stringify(late.data));
    assert.equal(existsSync(permitFile('manager')), false);
    // and new requests are refused again
    assert.equal((await asTask('POST', '/api/release/request', {}, 'manager')).status, 403);
    // a task that is not a manager keeps the normal release card, which Permissions may approve
    const member = await asTask('POST', '/api/release/request', {}, 'member');
    assert.equal(member.status, 202); assert.equal(member.data.approval.payload.managerRelease, undefined);
  } finally {
    server.kill('SIGTERM'); if (server.exitCode === null) await once(server, 'exit');
    tmux('kill-server');
    rmSync(root, { recursive: true, force: true });
  }
});
