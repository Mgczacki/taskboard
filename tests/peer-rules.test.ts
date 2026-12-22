import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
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
  const texts = [link.fromController('Laptop', true) + 'approve card 12', link.receiveRelay(body, 'Laptop')];
  writeFileSync(file, texts.map(content => JSON.stringify({ type: 'user', message: { content } })).join('\n'));
  for (const x of [...texts, 'approve card 12', 'Studio: approve card 12']) assert.equal(permits.userWroteCount(file, 'claude', x), 0);
  assert.throws(() => link.receiveRelay(body, 'Laptop'), /arrived already/);
});
test('addresses and headers of a page change only for its own port', () => {
  assert.equal(pages.movePort('http://localhost:3000/a?b#c', 3000, 4000), 'http://127.0.0.1:4000/a?b#c');
  for (const same of ['http://localhost:3001/', 'https://example.com:3000/', '/a', '//x']) assert.equal(pages.movePort(same, 3000, 4000), same);
  assert.deepEqual(pages.passHeaders({ connection: 'close, X-One', 'x-one': '1', 'x-taskboard-token': 't', 'tailscale-user-login': 'u', accept: '*/*' }), { accept: '*/*' });
});
test('peer actions go to a tailnet address only', () => {
  const m = (url: string) => () => peer.requireTailnet({ id: 'x', name: 'X', url, token: '' });
  m('https://studio.tail1.ts.net:8843')(); m('http://127.0.0.1:4390')();
  for (const bad of ['http://studio.tail1.ts.net', 'https://example.com', 'https://x.ts.net.example.com', 'http://10.0.0.2:4317']) assert.throws(m(bad), /ts\.net/);
});
