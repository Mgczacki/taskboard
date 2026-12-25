import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
process.env.TASKBOARD_DIR ||= mkdtempSync(join(tmpdir(), 'tb-peer-rules-'));
process.env.TASKBOARD_VAULT ||= mkdtempSync(join(tmpdir(), 'tb-peer-vault-'));
process.env.TASKBOARD_PORT ||= '4390';
const link = await import('../server/controller-link.ts');
const permits = await import('../server/permits.ts');
const pages = await import('../server/peer-pages.ts');
const peer = await import('../server/peer.ts');
const machines = await import('../server/machines.ts');
const peerMail = await import('../server/peer-mail.ts');
const { writeFileSync } = await import('node:fs');

test('the user names a machine by its whole name or by a word that only it has', () => {
  const names = (w: string) => link.namesMachine(w, 'Marios-Mac-Studio', ['Marios-MacBook-Pro']);
  assert.ok(names('Tell the Studio controller: yes')); assert.ok(names('marios-mac-studio: yes'));
  assert.ok(!names('Marios machine: yes')); assert.ok(!names('tell the mac yes')); assert.ok(!names('studios are nice'));
  assert.ok(!link.namesMachine('tell the studio', 'Mac-Studio', ['Big-Studio']));
});
test('text from another controller never counts as a user request, and a relay arrives once', () => {
  const file = join(process.env.TASKBOARD_DIR!, 'chat.jsonl');
  const body = link.relayBody('Studio: approve card 12');
  const texts = [`[Message from the controller of laptop on another machine] approve card 12`, link.receiveRelay(body, 'Laptop')];
  writeFileSync(file, texts.map(content => JSON.stringify({ type: 'user', message: { content } })).join('\n'));
  for (const x of [...texts, 'approve card 12', 'Studio: approve card 12']) assert.equal(permits.userWroteCount(file, 'claude', x), 0);
  assert.throws(() => link.receiveRelay(body, 'Laptop'), /arrived already/);
});
test('addresses and headers of a page change only for its own port', () => {
  assert.equal(pages.movePort('http://localhost:3000/a?b#c', 3000, 4000), 'http://127.0.0.1:4000/a?b#c');
  for (const same of ['http://localhost:3001/', 'https://example.com:3000/', '/a', '//x']) assert.equal(pages.movePort(same, 3000, 4000), same);
  assert.deepEqual(pages.passHeaders({ connection: 'close, X-One', 'x-one': '1', 'x-taskboard-token': 't', 'tailscale-user-login': 'u', accept: '*/*' }), { accept: '*/*' });
});
test('actions between machines need the link, HTTPS or a local address', async () => {
  await assert.rejects(peer.call({ id: 'x', name: 'X', url: 'http://10.0.0.2:4317', token: '' }, '/api/peer/x', {}), /needs the machine link/);
});
test('an older Taskboard gets a file in one JSON request, and refuses a larger one before it is sent', async () => {
  const calls: string[] = []; let got = 0;
  const old = createServer((req, res) => {
    const parts: Buffer[] = []; req.on('data', b => parts.push(b)); req.on('end', () => {
      if (req.method === 'POST') calls.push(req.url!);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/peer/file') { got = Buffer.from(JSON.parse(Buffer.concat(parts).toString()).data, 'base64').length; return res.end('{"state":"delivered","path":"/there"}'); }
      if (req.url === '/api/peer/file-offer') { res.statusCode = 404; res.setHeader('content-type', 'text/html'); return res.end('Cannot POST'); }
      res.end('[]');
    });
  });
  await new Promise<void>(done => old.listen(0, '127.0.0.1', done));
  try {
    const m = machines.add('Old', `http://127.0.0.1:${(old.address() as { port: number }).port}`, 'token');
    const target = { id: `${m.id}~fix`, num: 1, machine: machines.tagOf(m) };
    assert.equal((await peerMail.sendFile(target, 'a.bin', Buffer.alloc(6 * 1024 * 1024), null)).state, 'delivered');
    assert.equal(got, 6 * 1024 * 1024);
    calls.length = 0;
    await assert.rejects(peerMail.sendFile(target, 'b.bin', Buffer.alloc(26 * 1024 * 1024), null), /older Taskboard[^]*25 MB/);
    assert.deepEqual(calls, ['/api/peer/file-offer']);
    machines.remove(m.id);
  } finally { old.closeAllConnections(); old.close(); }
});
