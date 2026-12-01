// Touch and phone keyboard input of the phone view of a task browser (web/src/browserTouch.ts).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { KEEP, LONG_MS, MAX_ZOOM, inputMessages, keyDownMessages, pagePoint, pinched, placed, touchInput, type Pinch } from '../web/src/browserTouch.ts';

// a 1280 x 800 page drawn 320 x 200 at 10, 100: one screen pixel is 4 page pixels
const frame = { w: 1280, h: 800 }, box = { left: 10, top: 100, width: 320, height: 200 };
function rig() {
  let t = 0, next = 1;
  const timers = new Map<number, { at: number; f: () => void }>(), frames = new Map<number, () => void>();
  const sent: any[] = [], pinches: Pinch[] = [];
  const input = touchInput({ box: () => box, frame: () => frame, send: m => sent.push(m), pinch: p => pinches.push(p) }, {
    now: () => t, after: (ms, f) => { timers.set(next, { at: t + ms, f }); return next++; }, clear: h => { timers.delete(h as number); },
    frame: f => { frames.set(next, f); return next++; }, cancelFrame: h => { frames.delete(h); },
  });
  return {
    ...input, sent, pinches,
    tick(ms: number) { t += ms; for (const [k, x] of [...timers]) if (x.at <= t) { timers.delete(k); x.f(); } },
    draw() { const fs = [...frames.values()]; frames.clear(); fs.forEach(f => f()); },
  };
}

test('a tap is a left press and release at the point of the page', () => {
  const r = rig();
  r.down({ id: 1, x: 110, y: 150 }); r.tick(60); r.move({ id: 1, x: 113, y: 152 }); r.up(1);
  const m = { type: 'mouse', x: 400, y: 200, button: 'left', clickCount: 1, modifiers: 0 };
  assert.deepEqual(r.sent, [{ ...m, event: 'mousePressed', buttons: 1 }, { ...m, event: 'mouseReleased', buttons: 0 }]);
});

test('a second tap at the same place soon is a double click; a late or far one is not', () => {
  const r = rig(), tap = (x: number) => { r.down({ id: 1, x, y: 150 }); r.up(1); };
  tap(110); r.tick(150); tap(112); r.tick(1000); tap(112); r.tick(100); tap(200);
  assert.deepEqual(r.sent.filter(m => m.event === 'mousePressed').map(m => m.clickCount), [1, 2, 1, 1]);
});

test('a tap beside the picture sends nothing', () => {
  const r = rig();
  r.down({ id: 1, x: 110, y: 340 }); r.up(1);
  assert.deepEqual(r.sent, []);
});

test('a swipe scrolls the page with the finger, from the start point, and clicks nothing', () => {
  const r = rig();
  r.down({ id: 1, x: 110, y: 250 });
  r.move({ id: 1, x: 110, y: 235 }); r.move({ id: 1, x: 110, y: 220 });
  assert.equal(r.sent.length, 0);
  r.draw();
  assert.deepEqual(r.sent, [{ type: 'mouse', event: 'mouseWheel', x: 400, y: 600, dx: 0, dy: 120, modifiers: 0 }]);
  r.move({ id: 1, x: 100, y: 220 }); r.up(1); r.tick(LONG_MS);
  assert.deepEqual(r.sent.slice(1).map(m => [m.event, m.dx, m.dy]), [['mouseWheel', 40, 0]]);
});

test('a long press is one right click, and the release adds no tap', () => {
  const r = rig();
  r.down({ id: 1, x: 110, y: 150 }); r.tick(LONG_MS); r.move({ id: 1, x: 150, y: 190 }); r.up(1); r.draw();
  assert.deepEqual(r.sent.map(m => [m.event, m.button, m.buttons]), [['mousePressed', 'right', 2], ['mouseReleased', 'right', 0]]);
});

test('a pinch zooms the picture and sends Chrome nothing, also when one finger stays', () => {
  const r = rig();
  r.down({ id: 1, x: 100, y: 200 }); r.down({ id: 2, x: 200, y: 200 });
  r.move({ id: 2, x: 300, y: 200 });
  assert.deepEqual(r.pinches, [{ factor: 2, cx: 200, cy: 200, dx: 50, dy: 0 }]);
  r.up(2); r.move({ id: 1, x: 100, y: 120 }); r.up(1); r.tick(LONG_MS); r.draw();
  assert.deepEqual(r.sent, []);
  // the next touch works again
  r.down({ id: 3, x: 110, y: 150 }); r.up(3);
  assert.equal(r.sent.length, 2);
});

test('a canceled touch sends no click', () => {
  const r = rig();
  r.down({ id: 1, x: 110, y: 150 }); r.cancel(1); r.tick(LONG_MS);
  assert.deepEqual(r.sent, []);
});

test('a point of the screen maps to the page, with the edges inside the page', () => {
  assert.deepEqual(pagePoint({ x: 10, y: 100 }, box, frame), { x: 0, y: 0, inside: true });
  assert.deepEqual(pagePoint({ x: 330, y: 300 }, box, frame), { x: 1279, y: 799, inside: true });
  assert.equal(pagePoint({ x: 5, y: 100 }, box, frame).inside, false);
});

test('zoom 1 shows the whole page; a zoomed picture has no empty edge and keeps the point between the fingers', () => {
  const view = { w: 390, h: 600 };
  assert.deepEqual(placed({ z: 1, x: -50, y: 30 }, view, frame), { z: 1, x: 0, y: 0, w: 390, h: 243.75 });
  const z = pinched({ z: 1, x: 0, y: 0 }, { factor: 4, cx: 195, cy: 100, dx: 0, dy: 0 }, view, frame);
  assert.deepEqual(z, { z: 4, x: 195 - 195 * 4, y: 100 - 100 * 4 });
  assert.equal(pinched(z, { factor: 100, cx: 0, cy: 0, dx: 0, dy: 0 }, view, frame).z, MAX_ZOOM);
  // two fingers move the picture, and it stops at its edge
  assert.equal(pinched(z, { factor: 1, cx: 0, cy: 0, dx: 5000, dy: 0 }, view, frame).x, 0);
  assert.equal(pinched(z, { factor: 0.01, cx: 0, cy: 0, dx: 0, dy: 0 }, view, frame).z, 1);
});

test('typed text goes as text; Enter and Backspace go as a key down and up', () => {
  assert.deepEqual(inputMessages('insertText', 'a'), [{ type: 'text', text: 'a' }]);
  assert.deepEqual(inputMessages('insertText', KEEP), []);
  const key = (k: string, keyCode: number, modifiers = 0) => [true, false].map(down => ({ type: 'key', down, key: k, code: k, keyCode, modifiers }));
  assert.deepEqual(inputMessages('insertLineBreak', null), key('Enter', 13));
  assert.deepEqual(inputMessages('deleteContentBackward', null), key('Backspace', 8));
  assert.deepEqual(inputMessages('deleteWordBackward', null), key('Backspace', 8, 1));
  assert.deepEqual(keyDownMessages({ key: 'Enter', isComposing: false, keyCode: 13 }, 0), key('Enter', 13));
  // a letter comes as input, and a key of the keyboard's own composition stays with it
  assert.deepEqual(keyDownMessages({ key: 'a', isComposing: false, keyCode: 65 }, 0), []);
  assert.deepEqual(keyDownMessages({ key: 'Backspace', isComposing: false, keyCode: 229 }, 0), []);
});

test('the phone layout has the browser view, which uses the shared socket code and keeps the size of the page', () => {
  const read = (f: string) => readFileSync(new URL(`../web/src/components/${f}`, import.meta.url), 'utf8');
  assert.match(read('Phone.tsx'), /<PhoneBrowser /);
  assert.match(read('PhoneBrowser.tsx'), /useBrowserView\(id, \{ keepSize: true \}\)/);
  assert.match(read('TaskBrowser.tsx'), /useBrowserView\(id, \{ autostart \}\)/);
  for (const f of ['PhoneBrowser.tsx', 'TaskBrowser.tsx']) assert.doesNotMatch(read(f), /new WebSocket\(/, f);
});
