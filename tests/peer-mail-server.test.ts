// Messages and files between tasks of two paired servers (server/peer-mail.ts), with two real servers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const port = () => new Promise<number>(done => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => done(p)); }); });
async function until<T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 250; i++) { try { const v = await read(); if (v) return v; } catch { /* not ready */ } await delay(100); }
  throw new Error(`Timed out: ${what}`);
}
// bytes that are not valid UTF-8, so a copy through text changes them
const png = Buffer.from('89504e470d0a1a0a0000000d49484452fffefdfc80818283', 'hex');

test('messages and files reach a task on another machine, once and with their sender', { timeout: 120000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-peer-')));
  type Name = 'a' | 'b';
  const ports = { a: await port(), b: await port() }, token = { a: 'a'.repeat(48), b: 'b'.repeat(48) };
  const url = (n: Name) => `http://127.0.0.1:${ports[n]}`, box = (n: Name, d: string) => join(root, n, 'vault', 'tasks', 'fix-1', d);
  const children: ChildProcess[] = [];
  const start = (n: Name) => {
    const c = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: resolve('.'), stdio: 'ignore',
      env: { ...process.env, TASKBOARD_PORT: String(ports[n]), TASKBOARD_DIR: join(root, n, 'state'), TASKBOARD_VAULT: join(root, n, 'vault'), TASKBOARD_TMUX_SOCKET: `tb-peer-${ports[n]}` } });
    children.push(c); return c;
  };
  for (const [n, o] of [['a', 'b'], ['b', 'a']] as [Name, Name][]) {
    const state = join(root, n, 'state'); mkdirSync(state, { recursive: true }); mkdirSync(box(n, 'outbox'), { recursive: true });
    writeFileSync(join(state, 'token'), token[n]); writeFileSync(join(state, 'machine-id'), `${n.repeat(8)}-1111-4111-8111-111111111111`);
    writeFileSync(join(state, 'machine.json'), JSON.stringify({ name: `host-${n}`, controller: { autostart: false } }));
    writeFileSync(join(state, 'machines.json'), JSON.stringify([{ id: `host-${o}`, name: `host-${o}`, url: url(o), token: token[o] }]));
    const now = new Date().toISOString();
    // set aside: a message waits in the queue of the task, and no agent starts
    writeFileSync(join(root, n, 'vault', 'tasks', 'fix-1.md'), `---\nid: fix-1\nnum: 1\ntitle: Fix on ${n}\nagent: claude\nstatus: parked\ncwd: ${root}\nfolder: ${root}\nsession: fix-1\ncreated: '${now}'\nupdated: '${now}'\nstatusAt: '${now}'\ndesc: test\n---\n`);
    writeFileSync(join(box(n, 'outbox'), 'pic.png'), png); writeFileSync(join(box(n, 'outbox'), 'plan.md'), `# plan ${n}`);
    writeFileSync(join(box(n, 'outbox'), 'page.html'), '<script>1</script>');
  }
  const dash = (n: Name) => ({ origin: url(n), 'content-type': 'application/json' });
  const send = async (n: Name, method: string, path: string, body?: unknown, headers: Record<string, string> = dash(n)) => {
    const r = await fetch(url(n) + path, { method, headers, body: body === undefined ? undefined : body instanceof Buffer ? new Uint8Array(body) : JSON.stringify(body) });
    const bytes = Buffer.from(await r.arrayBuffer()); let data: any; try { data = JSON.parse(bytes.toString()); } catch { data = bytes.toString(); }
    return { status: r.status, data, bytes, headers: r.headers };
  };
  const online = (n: Name, want = true) => until(async () => (await send(n, 'GET', '/api/machines')).data.some((m: any) => !m.local && m.online === want) && (!want || (await send(n, 'GET', '/api/tasks')).data.length === 2), `${n} sees the other machine ${want ? 'online' : 'offline'}`);
  const inbox = (n: Name) => existsSync(box(n, 'inbox')) ? readdirSync(box(n, 'inbox')).filter(f => !f.startsWith('.')) : [];
  const queued = async (n: Name) => JSON.stringify((await send(n, 'GET', '/api/tasks')).data.find((t: any) => t.id === 'fix-1'));
  try {
    start('a'); let b = start('b');
    await online('a'); await online('b');
    const agent = (n: Name) => ({ 'content-type': 'application/json', 'x-taskboard-token': token[n], 'x-tb-actor': 'fix-1', 'x-tb-task-token': readFileSync(join(root, n, 'state', 'task-tokens', 'fix-1'), 'utf8').trim() });

    // the user drops a file on the remote task, and sends documents in both directions
    const drop = await send('a', 'POST', '/api/tasks/host-b~fix-1/inbox/upload?name=drop.png', png, { origin: url('a'), 'content-type': 'application/octet-stream' });
    assert.equal(drop.status, 200, JSON.stringify(drop.data));
    assert.ok(readFileSync(join(box('b', 'inbox'), 'drop.png')).equals(png));
    const there = await send('a', 'POST', '/api/docs/send', { from: 'fix-1', name: 'pic.png', to: 'host-b~fix-1' });
    assert.equal(there.status, 200, JSON.stringify(there.data));
    assert.ok(readFileSync(join(box('b', 'inbox'), 'pic.png')).equals(png));
    const back = await send('a', 'POST', '/api/docs/send', { from: 'host-b~fix-1', name: 'plan.md', to: 'fix-1' });
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.equal(readFileSync(join(box('a', 'inbox'), 'plan.md'), 'utf8'), '# plan b');
    const docsB = (await send('b', 'GET', '/api/tasks/fix-1/docs')).data, docsA = (await send('a', 'GET', '/api/tasks/fix-1/docs')).data;
    assert.equal(docsB.inbox.find((d: any) => d.name === 'pic.png').from.ref, 'host-a#1');
    assert.equal(docsA.outbox.find((d: any) => d.name === 'pic.png').sentTo[0].ref, 'host-b#1');

    // a file of the other machine keeps its bytes, and its HTML stays in the sandbox
    const pic = await send('a', 'GET', `/api/files/~host-b${join(box('b', 'outbox'), 'pic.png')}`);
    assert.ok(pic.bytes.equals(png)); assert.match(pic.headers.get('content-type') || '', /image\/png/);
    for (const path of [`/api/files/~host-b${join(box('b', 'outbox'), 'page.html')}`, `/api/file?machine=host-b&path=${encodeURIComponent(join(box('b', 'outbox'), 'page.html'))}`])
      assert.match((await send('a', 'GET', path)).headers.get('content-security-policy') || '', /^sandbox /);

    // a task needs a card, which names the target. After the approval the text arrives with its sender.
    const asked = await send('a', 'POST', '/api/tasks/host-b~fix-1/send', { text: 'first text' }, agent('a'));
    assert.equal(asked.status, 202, JSON.stringify(asked.data));
    assert.equal(asked.data.approval.summary, 'send a message to host-b#1 Fix on b');
    assert.doesNotMatch(await queued('b'), /first text/);
    const doc = await send('a', 'POST', '/api/docs/send', { from: 'fix-1', name: 'plan.md', to: 'host-b~fix-1' }, agent('a'));
    assert.equal(doc.status, 202); assert.match(doc.data.approval.detail, /SHA-256/);
    assert.ok(!inbox('b').includes('plan.md'));
    assert.equal((await send('a', 'POST', '/api/docs/send', { from: 'host-b~fix-1', name: 'plan.md', to: 'fix-1' }, agent('a'))).status, 403);
    assert.equal((await send('a', 'POST', '/api/tasks/host-b~fix-1/inbox/upload?name=x', png, { ...agent('a'), 'content-type': 'application/octet-stream' })).status, 403);

    // with the all-task communication setting there is no card
    for (const n of ['a', 'b'] as Name[]) assert.equal((await send(n, 'PATCH', '/api/info', { allTaskCommunication: true })).status, 200);
    const direct = await send('a', 'POST', '/api/tasks/host-b~fix-1/send', { text: 'second text' }, agent('a'));
    assert.equal(direct.status, 200, JSON.stringify(direct.data)); assert.equal(direct.data.allTaskCommunication, true);
    const got = await queued('b');
    assert.match(got, /second text/); assert.match(got, /Message from task host-a#1/); assert.match(got, /not the user's approval/);
    assert.equal((await send('a', 'POST', '/api/docs/read', { from: 'host-b~fix-1', name: 'plan.md' }, agent('a'))).data.content, '# plan b');

    // the same id twice is one delivery; a request without the signature of a paired machine is refused
    const body = { id: 'same-id', to: 'fix-1', from: { id: 'fix-1', num: 1, title: 'Fix on a' }, name: 'once.txt', data: Buffer.from('x').toString('base64'), hash: createHash('sha256').update('x').digest('hex'), at: Date.now() };
    const signed = { 'content-type': 'application/json', 'x-taskboard-token': token.b, 'x-taskboard-peer-signature': createHmac('sha256', token.a).update('/api/peer/file\n' + JSON.stringify(body)).digest('hex') };
    for (let i = 0; i < 2; i++) assert.equal((await send('b', 'POST', '/api/peer/file', body, signed)).status, 200);
    assert.deepEqual(inbox('b').filter(f => f.startsWith('once')), ['once.txt']);
    assert.equal((await send('b', 'POST', '/api/peer/file', { ...body, id: 'other', name: 'forged.txt' }, signed)).status, 400);
    assert.ok(!inbox('b').includes('forged.txt'));

    // the other machine is off: the user sees an error, a task's message and file wait, and they arrive once
    b.kill(); await new Promise(r => b.on('exit', r));
    const typed = await send('a', 'POST', '/api/tasks/host-b~fix-1/send', { text: 'typed text' });
    assert.equal(typed.status, 502); assert.match(typed.data.error, /not reachable\. Nothing was sent/);
    const late = await send('a', 'POST', '/api/tasks/host-b~fix-1/send', { text: 'late text' }, agent('a'));
    assert.equal(late.data.waits, true, JSON.stringify(late.data));
    const lateDoc = await send('a', 'POST', '/api/docs/send', { from: 'fix-1', name: 'plan.md', to: 'host-b~fix-1' }, agent('a'));
    assert.equal(lateDoc.data.waits, true, JSON.stringify(lateDoc.data));
    b = start('b');
    await until(async () => inbox('b').includes('plan.md') && /late text/.test(await queued('b')), 'the waiting message and file arrive');
    await until(async () => inbox('a').filter(f => /^peer-.*-sent\.md$/.test(f)).length === 2, 'the sending task hears about both');
    assert.deepEqual(readdirSync(join(root, 'a', 'state', 'peer-outbox')), []);
    assert.equal(inbox('b').filter(f => f.startsWith('plan')).length, 1);
    assert.doesNotMatch(await queued('b'), /typed text/);
  } finally {
    for (const c of children) c.kill();
    await Promise.all(children.map(c => c.exitCode !== null || c.signalCode ? 0 : new Promise(r => c.on('exit', r))));
    rmSync(root, { recursive: true, force: true });
  }
});
