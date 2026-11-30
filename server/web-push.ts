// Web Push to paired phones (server/phone.ts), with node:crypto only:
// - the message is encrypted with aes128gcm for the browser's key (RFC 8291, RFC 8188), so the push service (Google FCM
//   for Chrome on Android) cannot read it;
// - the request carries a VAPID signature (RFC 8292) with the key pair in TB_DIR/phone-vapid.json (mode 0600).
// The text has the task number and title only: no command and no card detail. A log line names the push host only,
// never the push address, because the address is a credential of that browser.
import { createECDH, createHmac, createCipheriv, generateKeyPairSync, randomBytes, sign, createPrivateKey } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';
import * as phone from './phone.ts';
import type { Device, PushSubscriptionJSON } from './phone.ts';

const b64u = (b: Buffer) => b.toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');
const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest();

// ---------- RFC 8291 ----------
export interface EncryptOptions { asPrivate?: Buffer; salt?: Buffer; recordSize?: number }
export function encrypt(plaintext: Buffer, uaPublic: Buffer, authSecret: Buffer, opts: EncryptOptions = {}): Buffer {
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('The browser key is not an uncompressed P-256 key.');
  if (authSecret.length !== 16) throw new Error('The browser auth secret must be 16 bytes.');
  const ecdh = createECDH('prime256v1');
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  const salt = opts.salt || randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);
  const rs = opts.recordSize || 4096;
  if (plaintext.length + 1 + 16 > rs) throw new Error('The push message is too long for one record.');
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0); head.writeUInt32BE(rs, 16); head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, body]);
}

// ---------- RFC 8292 (VAPID) ----------
interface Vapid { publicKey: string; privateJwk: { kty: string; crv: string; d: string; x: string; y: string } }
let vapid: Vapid | null = null;
const vapidFile = () => join(TB_DIR, 'phone-vapid.json');
function keys(): Vapid {
  if (vapid) return vapid;
  try { if (existsSync(vapidFile())) { vapid = JSON.parse(readFileSync(vapidFile(), 'utf8')); if (vapid?.publicKey && vapid.privateJwk?.d) return vapid; } } catch { /* make new keys */ }
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' }) as Vapid['privateJwk'];
  vapid = { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)])), privateJwk: { kty: 'EC', crv: 'P-256', d: jwk.d, x: jwk.x, y: jwk.y } };
  writeFileSync(vapidFile(), JSON.stringify(vapid), { mode: 0o600 });
  return vapid;
}
export const publicKey = () => keys().publicKey;
export function vapidHeader(endpoint: string, now = Date.now()): string {
  const k = keys();
  const aud = new URL(endpoint).origin;
  const part = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: 'mailto:taskboard@localhost' })}`;
  const sig = sign('sha256', Buffer.from(unsigned), { key: createPrivateKey({ key: k.privateJwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${k.publicKey}`;
}

// ---------- sending ----------
export interface PushMessage { title: string; body: string; tag: string; url: string }
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: Buffer }) => Promise<{ status: number }>;
let fetcher: Fetch = (url, init) => fetch(url, { ...init, body: new Uint8Array(init.body) });
export function setFetchForTest(f: Fetch) { fetcher = f; }
export async function send(sub: PushSubscriptionJSON, msg: PushMessage): Promise<number> {
  const host = phone.pushHost(sub.endpoint);
  const body = encrypt(Buffer.from(JSON.stringify(msg)), unb64u(sub.keys.p256dh), unb64u(sub.keys.auth));
  const r = await fetcher(sub.endpoint, {
    method: 'POST', body,
    headers: { authorization: vapidHeader(sub.endpoint), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '3600', urgency: 'high', topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) },
  });
  if (r.status >= 300) console.error(`${new Date().toISOString()} phone push to ${host}: HTTP ${r.status}`);
  return r.status;
}
async function sendTo(d: Device, msg: PushMessage): Promise<string> {
  if (!d.push) return 'off';
  try {
    const status = await send(d.push, msg);
    // 404 and 410: the browser ended this subscription
    if (status === 404 || status === 410) { phone.setPush(d.id, null); return `The push service ended this subscription (HTTP ${status}). Turn notifications on again on the phone.`; }
    return status < 300 ? 'sent' : `The push service answered HTTP ${status}.`;
  } catch (e) { return `Not sent: ${(e as Error).message}`; }
}
export const sendTest = (d: Device) => sendTo(d, { title: 'Taskboard', body: 'Test notification from Taskboard.', tag: 'test', url: '/' });
export async function broadcast(msg: PushMessage): Promise<void> {
  const list = phone.devices().filter(d => d.push);
  await Promise.all(list.map(d => sendTo(d, msg)));
}

// ---------- what sends a push ----------
export interface TaskLike { id: string; num: number; title: string; status: string; role?: string }
export interface CardLike { id: string; actor: string; action: string; state: string }
const short = (s: string) => s.length > 60 ? s.slice(0, 59) + '…' : s;
const taskName = (t: TaskLike) => t.role === 'controller' || t.id === 'controller' ? 'Controller' : `#${t.num} ${short(t.title)}`;
const FINISHED = ['unread', 'idle', 'review'];
// The message for a status change, or null. A task that needs input, and a turn that ends (working to unread, idle or review).
export function taskMessage(before: string | undefined, t: TaskLike): PushMessage | null {
  if (before === undefined || before === t.status) return null;
  const url = `/?phone-task=${encodeURIComponent(t.id)}`;
  if (t.status === 'needs-you') return { title: 'Needs your input', body: taskName(t), tag: `needs-${t.id}`, url };
  if (before === 'working' && FINISHED.includes(t.status))
    return t.id === 'controller' ? { title: 'Controller replied', body: 'The controller finished its turn.', tag: 'done-controller', url } : { title: 'Task finished', body: taskName(t), tag: `done-${t.id}`, url };
  return null;
}
export function cardMessage(card: CardLike, task: TaskLike | undefined): PushMessage {
  return { title: 'Approval card waiting', body: `${task ? taskName(task) : card.actor} · ${card.action}`, tag: `card-${card.id}`, url: '/#waiting' };
}

export interface Sources {
  tasks: () => TaskLike[]; task: (id: string) => TaskLike | undefined; cards: () => CardLike[];
  onTask: (fn: (t: TaskLike) => void) => void; onCards: (fn: () => void) => void;
}
// Starts the listeners. Cards and statuses that exist at start send nothing. The same tag sends once in 30 seconds.
export function start(src: Sources, out: (m: PushMessage) => void = m => { void broadcast(m); }) {
  const statuses = new Map(src.tasks().map(t => [t.id, t.status]));
  const seen = new Set(src.cards().filter(c => c.state === 'pending').map(c => c.id));
  const last = new Map<string, number>();
  const emit = (m: PushMessage) => {
    const now = Date.now();
    if ((last.get(m.tag) || 0) > now - 30_000) return;
    last.set(m.tag, now);
    if (phone.devices().some(d => d.push)) out(m);
  };
  src.onTask(t => {
    const before = statuses.get(t.id);
    statuses.set(t.id, t.status);
    const m = taskMessage(before, t);
    // a task that waits on an approval card got the card's notice already
    if (m && t.status === 'needs-you' && src.cards().some(c => c.state === 'pending' && c.actor === t.id)) return;
    if (m) emit(m);
  });
  src.onCards(() => {
    for (const c of src.cards()) {
      if (c.state !== 'pending' || seen.has(c.id)) continue;
      seen.add(c.id);
      emit(cardMessage(c, src.task(c.actor)));
    }
  });
}
