// Web Push for paired phones (server/web-push.ts): the encryption against the example in RFC 8291, the VAPID
// signature, the push hosts, and the status changes and cards that send a notice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TASKBOARD_DIR = mkdtempSync(join(tmpdir(), 'tb-phone-push-'));
process.env.TASKBOARD_VAULT = mkdtempSync(join(tmpdir(), 'tb-phone-push-vault-'));
const push = await import('../server/web-push.ts');
const phone = await import('../server/phone.ts');

const u = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'base64url');

test('encrypt gives the exact message of RFC 8291 section 5', () => {
  const out = push.encrypt(Buffer.from('When I grow up, I want to be a watermelon'),
    u('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'), u('BTBZMqHH6r4Tts7J_aSIgg'),
    { asPrivate: u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), salt: u('DGv6ra1nlYgDCS1FRnbzlw') });
  assert.equal(out.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('a browser key decrypts a message with a new sender key and salt', () => {
  const ua = createECDH('prime256v1'); ua.generateKeys();
  const auth = Buffer.alloc(16, 7);
  const out = push.encrypt(Buffer.from('{"title":"x"}'), ua.getPublicKey(), auth);
  const salt = out.subarray(0, 16), idlen = out[20], as = out.subarray(21, 21 + idlen), body = out.subarray(21 + idlen);
  const h = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
  const ikm = h(h(auth, ua.computeSecret(as)), Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), as, Buffer.from([1])]));
  const prk = h(salt, ikm);
  const d = createDecipheriv('aes-128-gcm', h(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16), h(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12));
  d.setAuthTag(body.subarray(body.length - 16));
  const plain = Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]);
  assert.equal(plain.toString(), '{"title":"x"}\x02');
});

test('the VAPID header carries a valid ES256 signature for the push origin', () => {
  const header = push.vapidHeader('https://fcm.googleapis.com/fcm/send/abc', Date.parse('2026-11-30T00:00:00Z'));
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
  assert.ok(m, header);
  const claims = JSON.parse(Buffer.from(m[2], 'base64url').toString());
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.ok(claims.exp > Date.parse('2026-11-30T00:00:00Z') / 1000);
  const raw = Buffer.from(m[4], 'base64url');
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url')));
  assert.equal(push.publicKey(), m[4]);
});

test('only known push services are accepted as a push address', () => {
  assert.equal(phone.pushHost('https://fcm.googleapis.com/fcm/send/x'), 'fcm.googleapis.com');
  assert.equal(phone.pushHost('https://updates.push.services.mozilla.com/wpush/v2/x'), 'updates.push.services.mozilla.com');
  for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1:4317/api/restart', 'https://fcm.googleapis.com.evil.example/x', 'not a url'])
    assert.throws(() => phone.pushHost(bad), /push/);
});

test('status changes: needs input and a finished turn send a notice, other changes do not', () => {
  const t = (status: string) => ({ id: 't1', num: 1, title: 'Fix the login page', status });
  assert.equal(push.taskMessage(undefined, t('needs-you')), null, 'a task seen for the first time');
  assert.equal(push.taskMessage('working', t('needs-you'))?.title, 'Needs your input');
  assert.equal(push.taskMessage('working', t('unread'))?.title, 'Task finished');
  assert.equal(push.taskMessage('working', t('review'))?.body, '#1 Fix the login page');
  assert.equal(push.taskMessage('idle', t('unread')), null);
  assert.equal(push.taskMessage('working', t('stopped')), null);
  assert.equal(push.taskMessage('working', { id: 'controller', num: 0, title: 'Controller', status: 'idle', role: 'controller' })?.title, 'Controller replied');
  assert.equal(push.taskMessage('working', t('needs-you'))?.url, '/?phone-task=t1');
});

test('start: new cards and changes send once, a task with a card gets only the card notice', () => {
  const tasks = new Map([['t1', { id: 't1', num: 1, title: 'One', status: 'working' }], ['t2', { id: 't2', num: 2, title: 'Two', status: 'working' }]]);
  let cards = [{ id: 'old', actor: 't1', action: 'merge', state: 'pending' }];
  let onTask: (t: any) => void = () => {}, onCards: () => void = () => {};
  const sent: { title: string; body: string }[] = [];
  phone.resetForTest();
  // a paired device with notifications on, so start() sends
  const r = phone.pair({ code: phone.newCode().code, name: 'p' }) as { device: { id: string } };
  phone.setPush(r.device.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'a', auth: 'b' } });
  push.start({ tasks: () => [...tasks.values()], task: id => tasks.get(id), cards: () => cards, onTask: fn => { onTask = fn; }, onCards: fn => { onCards = fn; } }, m => sent.push(m));
  onCards();
  assert.equal(sent.length, 0, 'a card that existed at start');
  cards = [...cards, { id: 'new', actor: 't2', action: 'permit', state: 'pending' }];
  onCards(); onCards();
  assert.deepEqual(sent.map(s => s.body), ['#2 Two · permit']);
  tasks.set('t2', { ...tasks.get('t2')!, status: 'needs-you' }); onTask(tasks.get('t2'));
  assert.equal(sent.length, 1, 'the card notice covers the task');
  tasks.set('t1', { ...tasks.get('t1')!, status: 'unread' }); onTask(tasks.get('t1'));
  assert.deepEqual(sent.map(s => s.title), ['Approval card waiting', 'Task finished']);
});

test('send posts the encrypted body with the push headers and drops an ended subscription', async () => {
  phone.resetForTest();
  const r = phone.pair({ code: phone.newCode().code, name: 'p' }) as { device: { id: string } };
  const ua = createECDH('prime256v1'); ua.generateKeys();
  phone.setPush(r.device.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') } });
  const calls: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
  push.setFetchForTest(async (url, init) => { calls.push({ url, headers: init.headers, body: init.body }); return { status: calls.length === 1 ? 201 : 410 }; });
  assert.equal(await push.sendTest(phone.device(r.device.id)!), 'sent');
  assert.equal(calls[0].headers['content-encoding'], 'aes128gcm');
  assert.match(calls[0].headers.authorization, /^vapid t=/);
  assert.ok(!calls[0].body.toString('latin1').includes('Test notification'), 'the body is encrypted');
  assert.match(await push.sendTest(phone.device(r.device.id)!), /ended this subscription/);
  assert.equal(phone.device(r.device.id)!.push, undefined);
});
