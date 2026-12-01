import { TestResources } from './helpers/test-resources.ts';
// A phone view (keepSize) of a task browser with a real headless Chrome: it gets frames, does not change the size of the
// page that the Mac view set, and stops its screencast when it is hidden or closed. Skipped when Chrome is not installed.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import WebSocket from 'ws';

const resources = new TestResources();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-phone-browser-')));
resources.browserRoot(root);
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-phone-browser-${process.pid}`);
mkdirSync(process.env.TASKBOARD_DIR);
writeFileSync(join(root, 'state', 'machine.json'), JSON.stringify({ name: 'phone-browser', controller: { autostart: false, remoteControl: false } }));
const browser = await import('../server/task-browser.ts');
const skip = browser.chromePath() ? false : 'Chrome is not installed';
const ID = 'phone-view';
after(async () => { await browser.stop(ID).catch(() => {}); });

class View extends EventEmitter {
  readyState: number = WebSocket.OPEN; bufferedAmount = 0; frames = 0; size = { w: 0, h: 0 };
  send(d: string | Buffer) { if (typeof d !== 'string') { this.frames++; this.say({ type: 'drawn' }); } else { const m = JSON.parse(d); if (m.type === 'frameSize') this.size = { w: m.w, h: m.h }; } }
  say(m: object) { setImmediate(() => this.emit('message', JSON.stringify(m))); }
  close() {}
}
const until = async (what: string, f: () => boolean) => { for (let i = 0; i < 200; i++) { if (f()) return; await new Promise(r => setTimeout(r, 50)); } assert.fail(what); };

test('the phone view keeps the size of the Mac view and stops its screencast', { skip, timeout: 90000 }, async () => {
  await browser.ensure(ID);
  // a page that changes all the time, so frames keep coming
  await browser.openTab(ID, 'data:text/html,<body><script>setInterval(()=>{document.body.textContent=Math.random()},50)</script>');
  const list = await browser.status(ID);
  const target = list.tabs.find(t => t.url.startsWith('data:'))!.id;
  const mac = new View(), phone = new View();
  browser.attachViewer(mac as any, ID, false);
  mac.say({ type: 'hello', acks: true }); mac.say({ type: 'size', w: 901, h: 607 });
  mac.say({ type: 'select', id: target });
  await until('the Mac view got its size', () => mac.size.w === 901 && mac.size.h === 607);
  browser.attachViewer(phone as any, ID, false, true);
  phone.say({ type: 'hello', acks: true }); phone.say({ type: 'select', id: target });
  await until('the phone got frames', () => phone.frames > 3);
  assert.deepEqual(phone.size, { w: 901, h: 607 });
  assert.deepEqual(mac.size, { w: 901, h: 607 });
  phone.say({ type: 'visible', on: false });
  await new Promise(r => setTimeout(r, 700));
  const still = phone.frames;
  await new Promise(r => setTimeout(r, 700));
  assert.equal(phone.frames, still, 'no frames while the view is hidden');
  phone.say({ type: 'visible', on: true });
  await until('frames come back', () => phone.frames > still);
  phone.readyState = WebSocket.CLOSED; phone.emit('close');
  await new Promise(r => setTimeout(r, 500));
  const closed = phone.frames;
  await new Promise(r => setTimeout(r, 500));
  assert.equal(phone.frames, closed, 'no frames after the view closed');
  assert.deepEqual(mac.size, { w: 901, h: 607 });
  mac.readyState = WebSocket.CLOSED; mac.emit('close');
});
