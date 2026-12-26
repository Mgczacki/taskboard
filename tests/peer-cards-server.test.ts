// Two real Taskboard servers, "alpha-laptop" and "beta-studio", paired with each other: the cards of beta show on alpha,
// and the dashboard of alpha answers them (server/peer-cards.ts).
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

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

test('the cards of a paired machine show here and are answered here', { timeout: 150000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-cards-')));
  const names = { alpha: 'Alpha-Laptop', beta: 'Beta-Studio' };
  type Name = keyof typeof names;
  const ids = { alpha: 'aaaaaaaa-1111-4111-8111-111111111111', beta: 'bbbbbbbb-2222-4222-8222-222222222222' };
  const tokens = { alpha: 'a'.repeat(48), beta: 'b'.repeat(48) };
  const ports = { alpha: await freePort(), beta: await freePort() };
  const url = { alpha: `http://127.0.0.1:${ports.alpha}`, beta: `http://127.0.0.1:${ports.beta}` };
  const socket = (n: Name) => `tb-cards-${ports[n]}`, project = join(root, 'project');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TASK_|TB_|TASKBOARD_)/.test(key)));
  const children: Partial<Record<Name, ChildProcess>> = {}, output = { alpha: '', beta: '' };
  mkdirSync(project); mkdirSync(join(root, 'reading'));
  const start = (n: Name) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...clean, TASKBOARD_PORT: String(ports[n]), TASKBOARD_DIR: join(root, n, 'state'), TASKBOARD_VAULT: join(root, n, 'vault'), TASKBOARD_TMUX_SOCKET: socket(n) } });
    for (const s of [child.stdout, child.stderr]) s!.on('data', b => { output[n] += b; });
    children[n] = child;
  };
  const stop = (n: Name) => new Promise<void>(r => { const c = children[n]; if (!c || c.exitCode !== null || c.signalCode) return r(); c.once('exit', () => r()); c.kill(); });
  for (const [n, other] of [['alpha', 'beta'], ['beta', 'alpha']] as [Name, Name][]) {
    const state = join(root, n, 'state'), tasks = join(root, n, 'vault', 'tasks'), now = new Date().toISOString();
    mkdirSync(state, { recursive: true }); mkdirSync(join(tasks, 'fix', 'outbox'), { recursive: true });
    mkdirSync(join(tasks, 'codex'));
    writeFileSync(join(state, 'token'), tokens[n]); writeFileSync(join(state, 'machine-id'), ids[n]);
    writeFileSync(join(state, 'machine.json'), JSON.stringify({ name: names[n], controller: { autostart: false, remoteControl: false } }));
    writeFileSync(join(state, 'machines.json'), JSON.stringify([{ id: other, name: names[other], url: url[other], token: tokens[other], identity: ids[other] }]));
    for (const [id, num, extra] of [['fix', n === 'alpha' ? 1 : 7, {}], ['other', 20, {}], ['codex', 408, { agent: 'codex', sessionId: 'test-408', status: 'needs-you', statusSource: 'Codex questions on screen' }], ['controller', 0, { role: 'controller' }]] as const)
      writeFileSync(join(tasks, `${id}.md`), `---\n${Object.entries({ id, num, title: `${id} on ${n}`, agent: 'claude', status: 'idle', cwd: project, folder: project, session: `${id}-${n}`, created: now, updated: now, statusAt: now, ...extra }).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n`);
  }
  type Who = 'user' | 'task' | 'controller' | 'token';
  const headers = (n: Name, who: Who): Record<string, string> => who === 'user' ? { origin: url[n], referer: `${url[n]}/` } : { 'x-taskboard-token': tokens[n],
    ...(who === 'task' ? { 'x-tb-actor': 'fix', 'x-tb-task-token': readFileSync(join(root, n, 'state', 'task-tokens', 'fix'), 'utf8').trim() }
      : who === 'controller' ? { 'x-tb-actor': 'controller', 'x-tb-mail-controller': readFileSync(join(root, n, 'state', 'mail-controller.token'), 'utf8').trim() } : {}) };
  const call = async (n: Name, method: string, path: string, body?: unknown, who: Who = 'user') => {
    const r = await fetch(url[n] + path, { method, headers: { 'content-type': 'application/json', ...headers(n, who) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let data: any = text; try { data = JSON.parse(text); } catch { /* text */ }
    return { status: r.status, data };
  };
  const ok = async (...a: Parameters<typeof call>) => { const r = await call(...a); assert.ok(r.status < 300, `${a[1]} ${a[2]}: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
  const cards = () => ok('alpha', 'GET', '/api/approvals') as Promise<any[]>;
  const shown = (test: (a: any) => boolean, what: string) => until(async () => (await cards()).find(test), what);
  const onBeta = (id: string) => ok('beta', 'GET', `/api/approvals/${id}`);
  const seen = (a: any) => ({ card: a.id.slice('beta~'.length), version: a.seen });
  const scope = (path: string, reason: string) => ok('beta', 'POST', '/api/scope/request', { kind: 'read', path, reason }, 'task').then(r => r.approval);
  const permit = (steps: object[]) => ok('beta', 'POST', '/api/permits', { reason: 'Make a file', steps }, 'task').then(r => r.permit);

  try {
    const terminal = join(root, 'question.cjs');
    const expanded = readFileSync(join('tests', 'fixtures', 'screens', 'codex-async-question.txt'), 'utf8')
      .replace('shift+→', '⇧→').replace('ctrl+]', '⌃]').replace('enter submit', '↵ submit');
    const collapsed = '• May I start a dedicated Taskboard task to replace the old scope advice?\n• Queued follow-up inputs\n  ? 1 question\n    ⇧← to answer';
    writeFileSync(terminal, `
      process.stdin.setRawMode(true);
      console.log(${JSON.stringify(collapsed)});
      process.stdin.on('data', data => {
        console.clear();
        if (data.toString() === '\\x1b[1;2D') console.log(${JSON.stringify(expanded)});
        else if (data.toString() === '\\r') console.log('› Ask Codex');
        else if (data.toString() === 'q') console.log(${JSON.stringify(collapsed)});
        else console.log('unexpected key');
      });
    `);
    execFileSync('tmux', ['-L', socket('beta'), 'new-session', '-d', '-s', 'codex-beta', '-x', '120', '-y', '30', process.execPath, terminal]);
    start('alpha'); start('beta');
    for (const [n, other] of [['alpha', 'beta'], ['beta', 'alpha']] as const)
      await until(async () => (await ok(n, 'GET', '/api/machines')).some((m: any) => m.id === other && m.online), `${n} reaches ${other}`);

    await t.test('read and answer a queued Codex question on beta and dismiss its stale card', async () => {
      const list = async () => (await ok('alpha', 'GET', '/api/pending')).items.find((i: any) => i.taskId === 'beta~codex');
      const item = await until(list, 'the queued question');
      assert.match(item.question, /^May I start/);
      const hidden = await ok('alpha', 'POST', '/api/dismiss', { item: item.id });
      assert.ok(hidden.sig.startsWith('beta~'));
      await until(async () => (await list())?.dismissed, 'the laptop hides the card');
      await ok('alpha', 'POST', '/api/dismiss/bring-back', { sig: hidden.sig });
      const opened = await ok('alpha', 'POST', `/api/pending/${item.id}/inspect`, {});
      assert.equal(opened.answerable, true);
      assert.equal(opened.options[0].label, 'Start the task');
      assert.deepEqual(await ok('alpha', 'POST', '/api/dismiss', { item: item.id }), { removed: true });
      const answer = await ok('alpha', 'POST', `/api/pending/${opened.id}/answer`, { option: 'o0' });
      assert.equal(answer.state, 'answered');
      await until(async () => !await list(), 'the card closes on alpha');
      execFileSync('tmux', ['-L', socket('beta'), 'send-keys', '-t', 'codex-beta', 'q']);
      await until(list, 'another question waits on beta');
    });

    await t.test('a permit of beta runs after a click on alpha', async () => {
      const file = join(project, 'made'), p = await permit([{ command: `/usr/bin/touch ${file}`, cwd: project }]);
      const card = await shown(a => a.payload?.permitId === `beta~${p.id}`, 'alpha shows the permit');
      assert.deepEqual([card.id, card.actor, card.machine.name, card.state], [`beta~${p.approvalId}`, 'beta~fix', 'Beta-Studio', 'pending']);
      const events = await new Promise<any>((done, fail) => { const ws = new WebSocket(`ws://127.0.0.1:${ports.alpha}/ws/events`, { origin: url.alpha }); ws.on('error', fail); ws.on('message', m => { const x = JSON.parse(String(m)); if (x.type === 'approvals') { done(x); ws.close(); } }); });
      assert.ok(events.approvals.some((a: any) => a.id === card.id));
      const detail = await ok('alpha', 'GET', `/api/permits/${card.payload.permitId}`);
      assert.deepEqual([detail.id, detail.taskId, detail.taskNum, detail.steps[0].command], [`beta~${p.id}`, 'beta~fix', 'beta-studio#7', `/usr/bin/touch ${file}`]);
      assert.ok((await ok('alpha', 'GET', '/api/permits')).some((x: any) => x.id === detail.id));
      assert.ok(!(await ok('beta', 'GET', '/api/approvals')).some((a: any) => a.machine), 'beta does not get its own cards back');

      // only the dashboard answers
      const decide = `/api/permits/${detail.id}/decide`;
      for (const who of ['task', 'controller', 'token'] as const) assert.equal((await call('alpha', 'POST', decide, { approve: true }, who)).status, 403, who);
      assert.equal(existsSync(file), false);
      const r = await ok('alpha', 'POST', decide, { approve: true, comment: 'go', seen: seen(card) });
      assert.equal(r.id, detail.id); assert.equal(existsSync(file), true);
      const done = await until(async () => { const a = await onBeta(p.approvalId); return a.state === 'approved' && a; }, 'beta ran it');
      assert.equal(done.decidedBy.by, 'user'); assert.equal(done.decidedBy.origin.userAgent, 'Taskboard on Alpha-Laptop');
      await shown(a => a.id === card.id && a.state === 'approved', 'alpha shows the result');
    });

    await t.test('a scope request is denied, reopened and approved', async () => {
      const s = await scope(join(root, 'reading'), 'first'), card = await shown(a => a.id === `beta~${s.id}`, 'alpha shows the scope request');
      const at = `/api/approvals/${card.id}`;
      assert.equal((await ok('alpha', 'POST', `${at}/deny`, { seen: seen(card) })).state, 'denied');
      assert.equal((await ok('alpha', 'POST', `${at}/undo`, {})).state, 'pending');
      const again = await shown(a => a.id === card.id && a.state === 'pending' && a.reopened, 'the card waits again');
      assert.equal((await call('alpha', 'POST', `${at}/approve`, { seen: seen(card) })).status, 409, 'the version from before the undo');
      assert.equal((await ok('alpha', 'POST', `${at}/approve`, { seen: seen(again) })).state, 'approved');
      assert.ok((await ok('beta', 'GET', '/api/scope', undefined, 'task')).scopes.some((x: any) => x.path === join(root, 'reading')));
    });

    await t.test('an answer to a card that changed runs nothing', async () => {
      mkdirSync(join(root, 'other'));
      const s = await scope(join(root, 'other'), 'the first reason'), old = await shown(a => a.id === `beta~${s.id}`, 'alpha shows the card');
      const next = await scope(join(root, 'other'), 'another reason');
      assert.equal(next.id, s.id, 'the new request keeps the id');
      const r = await call('alpha', 'POST', `/api/approvals/${old.id}/approve`, { seen: seen(old) });
      assert.equal(r.status, 409); assert.match(r.data.error, /changed after you read it/);
      assert.equal((await onBeta(s.id)).state, 'pending');
      const now = await shown(a => a.id === old.id && a.seen !== old.seen, 'alpha shows the new text');
      assert.match(now.detail, /another reason/);
      await ok('alpha', 'POST', `/api/approvals/${old.id}/deny`, { seen: seen(now) });
    });

    await t.test('Allow always saves the rule on beta', async () => {
      const r = await call('beta', 'POST', '/api/tasks/other/send', { text: 'hello' }, 'task');
      assert.equal(r.status, 202, JSON.stringify(r.data));
      const card = await shown(a => a.id === `beta~${r.data.approval.id}`, 'alpha shows the message card');
      assert.deepEqual([card.allow.from, card.allow.fromNum, card.allow.toNum], ['beta~fix', 'beta-studio#7', 'beta-studio#20']);
      const saved = await ok('alpha', 'POST', `/api/approvals/${card.id}/allow-always`, { scope: 'pair', seen: seen(card) });
      assert.equal(saved.approval.id, card.id);
      assert.equal((await ok('beta', 'GET', '/api/allow-rules')).rules.length, 1);
      assert.equal((await ok('alpha', 'GET', '/api/allow-rules')).rules.length, 0);
    });

    await t.test('a question of an agent is answered, and a dismiss works', async () => {
      const ask = (question: string) => call('beta', 'POST', '/api/hooks/claude', { taskId: 'fix', hold: true, input: { hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question, options: [{ label: 'Red' }, { label: 'Blue' }] }] } } }, 'token');
      const find = (question: string) => until(async () => (await ok('alpha', 'GET', '/api/pending')).items.find((i: any) => i.question === question), `alpha shows ${question}`);
      const hook = ask('Which color?'), item = await find('Which color?');
      assert.deepEqual([item.taskId, item.taskNum, item.machine.name], ['beta~fix', 'beta-studio#7', 'Beta-Studio']);
      const d = await ok('alpha', 'POST', '/api/dismiss', { item: item.id, label: 'Choice' });
      assert.ok((await ok('beta', 'GET', '/api/dismissed')).entries.length === 1);
      assert.deepEqual(await ok('alpha', 'POST', '/api/dismiss/bring-back', { sig: d.sig }), { ok: true });
      const answer = `/api/pending/${item.id}/answer`;
      assert.equal((await call('alpha', 'POST', answer, { option: 'o1' }, 'controller')).status, 403);
      const r = await ok('alpha', 'POST', answer, { option: 'o1', seen: { item: item.id.slice(5), version: item.seen } });
      assert.equal(r.id, item.id); assert.equal(r.answer.label, 'Blue');
      assert.match(JSON.stringify((await hook).data), /"Which color\?":"Blue"/);
    });

    await t.test('a document review is read, commented and accepted', async () => {
      const path = join(root, 'beta', 'vault', 'tasks', 'fix', 'outbox', 'plan.md'); writeFileSync(path, '# Plan of beta\n');
      const { id } = await ok('beta', 'POST', '/api/review/request', { path, task: 'fix' }, 'task');
      const item = (await ok('alpha', 'GET', '/api/review')).find((x: any) => x.id === `beta~${id}`);
      assert.deepEqual([item.task, item.taskNum, item.machine.id], ['beta~fix', 'beta-studio#7', 'beta']);
      assert.equal(await ok('alpha', 'GET', `/api/review/${item.id}/v/1`), '# Plan of beta\n');
      const c = await ok('alpha', 'POST', `/api/review/${item.id}/comment`, { block: -1, text: 'Good' });
      await ok('alpha', 'PATCH', `/api/review/${item.id}/comment/${c.id}`, { text: 'Good plan' });
      assert.equal((await ok('beta', 'GET', '/api/review'))[0].comments[0].text, 'Good plan');
      assert.equal((await ok('alpha', 'POST', `/api/review/${item.id}/accept`, {})).id, item.id);
      assert.equal((await ok('beta', 'GET', '/api/review'))[0].state, 'accepted');
    });

    await t.test('the controller lists the cards, and only a paired machine sends answers', async () => {
      const p = await permit([{ command: '/usr/bin/true', cwd: project }]);
      const card = await shown(a => a.id === `beta~${p.approvalId}`, 'alpha shows the card');
      const env = { ...clean, TB_URL: url.alpha, TASKBOARD_PORT: String(ports.alpha), TB_TOKEN_FILE: join(root, 'alpha', 'state', 'token'), TASK_ID: 'controller', TB_MAIL_CONTROLLER_TOKEN: headers('alpha', 'controller')['x-tb-mail-controller'] };
      const out = await new Promise<string>(done => execFile(process.execPath, ['bin/tb', 'approvals', 'list'], { env }, (_e, a, b) => done(a + b)));
      assert.match(out, new RegExp(`${card.id} .*on Beta-Studio · beta-studio#7`));
      assert.equal((await call('alpha', 'POST', `/api/approvals/${card.id}/controller-approve`, { version: card.seen, userRequest: `approve ${card.id}` }, 'controller')).status, 403);
      for (const path of ['/api/peer/cards', '/api/peer/card-action'])
        assert.equal((await call('beta', 'POST', path, { method: 'POST', path: `/api/permits/${p.id}/decide`, body: { approve: true }, at: Date.now() }, 'token')).status, 403);
      assert.equal((await onBeta(p.approvalId)).state, 'pending');

      // offline: the last known card stays, and the click says what happened
      await stop('beta');
      await until(async () => (await ok('alpha', 'GET', '/api/machines')).some((m: any) => m.id === 'beta' && !m.online), 'beta is offline');
      assert.ok((await cards()).some(a => a.id === card.id));
      const cached = async () => (await ok('alpha', 'GET', '/api/pending')).items.find((i: any) => i.taskId === 'beta~codex');
      assert.deepEqual(await ok('alpha', 'POST', '/api/dismiss', { item: (await cached()).id }), { removed: true, localOnly: true });
      assert.equal(await cached(), undefined);
      const r = await call('alpha', 'POST', `/api/permits/beta~${p.id}/decide`, { approve: true });
      assert.equal(r.status, 502); assert.match(r.data.error, /No answer from Beta-Studio/);
      await ok('alpha', 'DELETE', '/api/machines/beta');
      await until(async () => !(await cards()).some(a => a.machine), 'the cards of a removed machine go away');
    });
  } catch (e) { console.error(output.alpha.slice(-3000), '\n--- beta\n', output.beta.slice(-3000)); throw e; }
  finally {
    await Promise.all([stop('alpha'), stop('beta')]);
    for (const n of ['alpha', 'beta'] as const) await new Promise<void>(done => execFile('tmux', ['-L', socket(n), 'kill-server'], () => done()));
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
});
