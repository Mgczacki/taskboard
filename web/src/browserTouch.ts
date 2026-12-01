// Touch and phone keyboard input of the task browser view in the phone layout (PhoneBrowser.tsx). The gestures become
// the messages of the desktop view, which server/task-browser.ts handles:
// - tap: 'mousePressed' and 'mouseReleased' at the point. A second tap near it within DOUBLE_MS has clickCount 2.
// - one finger moves: 'mouseWheel' with the distance in CSS pixels of the page, so the page follows the finger. The
//   point is the start of the swipe, so one swipe scrolls one element.
// - long press (LONG_MS without a move): a right click.
// - two fingers: zoom and move the picture on the phone. Chrome gets nothing.
// After a pinch or a long press, the other moves count for nothing until all fingers are up.
// This file has no DOM, so the tests run it with their own clock.
import { wheelBatch } from './browserWheel.ts';

export const SLOP = 10, LONG_MS = 500, DOUBLE_MS = 300, DOUBLE_PX = 24, MAX_ZOOM = 6;
export interface Box { left: number; top: number; width: number; height: number }
export interface Size { w: number; h: number }
export interface Touch { id: number; x: number; y: number }
export interface Pinch { factor: number; cx: number; cy: number; dx: number; dy: number }

// a point of the screen in CSS pixels of the page. box: where the picture is on the screen. inside: on the picture.
export function pagePoint(p: { x: number; y: number }, box: Box, frame: Size): { x: number; y: number; inside: boolean } {
  const fx = box.width ? (p.x - box.left) / box.width : 0, fy = box.height ? (p.y - box.top) / box.height : 0;
  const at = (f: number, n: number) => Math.max(0, Math.min(n - 1, Math.round(f * n)));
  return { x: at(fx, frame.w), y: at(fy, frame.h), inside: fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1 };
}

// Where the picture is in the view: zoom 1 shows all of it. x and y: its left and top edge in pixels of the view.
export interface Zoom { z: number; x: number; y: number }
export function placed(v: Zoom, view: Size, frame: Size): Zoom & { w: number; h: number } {
  const z = Math.max(1, Math.min(MAX_ZOOM, v.z));
  const fit = Math.min(view.w / frame.w, view.h / frame.h) * z;
  const w = frame.w * fit, h = frame.h * fit;
  // a picture narrower than the view is in the middle, a lower one is at the top; a larger one has no empty edge
  const x = w <= view.w ? (view.w - w) / 2 : Math.max(view.w - w, Math.min(0, v.x));
  const y = h <= view.h ? 0 : Math.max(view.h - h, Math.min(0, v.y));
  return { z, x, y, w, h };
}
// One step of a pinch. cx and cy: the middle of the two fingers in the view after the step. The point of the picture
// that was between the fingers stays between them.
export function pinched(v: Zoom, p: Pinch, view: Size, frame: Size): Zoom {
  const now = placed(v, view, frame);
  const z = Math.max(1, Math.min(MAX_ZOOM, now.z * p.factor)), k = z / now.z;
  const next = placed({ z, x: p.cx - (p.cx - p.dx - now.x) * k, y: p.cy - (p.cy - p.dy - now.y) * k }, view, frame);
  return { z: next.z, x: next.x, y: next.y };
}

interface Clock { now(): number; after(ms: number, f: () => void): unknown; clear(h: unknown): void; frame(f: () => void): number; cancelFrame(h: number): void }
const realClock: Clock = {
  now: () => Date.now(), after: (ms, f) => setTimeout(f, ms), clear: h => clearTimeout(h as ReturnType<typeof setTimeout>),
  frame: f => requestAnimationFrame(f), cancelFrame: h => cancelAnimationFrame(h),
};
export interface TouchHost { box(): Box | null; frame(): Size; send(m: object): void; pinch(p: Pinch): void; onInput?(kind: 'tap' | 'long' | 'swipe'): void }

export function touchInput(host: TouchHost, clock: Clock = realClock) {
  const pts = new Map<number, Touch>();
  let mode: 'none' | 'press' | 'swipe' | 'pinch' | 'done' = 'none';
  let start: Touch | null = null, timer: unknown, last = { at: 0, x: 0, y: 0, count: 0 };
  const wheel = wheelBatch(m => host.send(m), clock.frame, clock.cancelFrame);
  const at = (p: Touch) => { const b = host.box(); return b && pagePoint(p, b, host.frame()); };
  const stopTimer = () => { if (timer !== undefined) clock.clear(timer); timer = undefined; };
  const click = (p: Touch, button: 'left' | 'right', count: number) => {
    const q = at(p); if (!q?.inside) return false;
    wheel.flush();
    const m = { type: 'mouse', x: q.x, y: q.y, button, clickCount: count, modifiers: 0 };
    host.send({ ...m, event: 'mousePressed', buttons: button === 'left' ? 1 : 2 });
    host.send({ ...m, event: 'mouseReleased', buttons: 0 });
    return true;
  };
  const two = () => [...pts.values()].slice(0, 2);
  const middle = (a: Touch, b: Touch) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) });
  const swipe = (dx: number, dy: number) => {
    const b = host.box(), f = host.frame(); if (!b?.width || !b.height || !start) return;
    const q = pagePoint(start, b, f);
    wheel.add({ deltaX: -dx * f.w / b.width || 0, deltaY: -dy * f.h / b.height || 0, deltaMode: 0, shiftKey: false }, { x: q.x, y: q.y }, 0, f);
    host.onInput?.('swipe');
  };
  const down = (p: Touch) => {
    pts.set(p.id, p);
    stopTimer();
    if (pts.size === 1) {
      mode = 'press'; start = p;
      timer = clock.after(LONG_MS, () => { timer = undefined; mode = 'done'; last = { at: 0, x: 0, y: 0, count: 0 }; if (click(p, 'right', 1)) host.onInput?.('long'); });
    } else if (pts.size === 2 && mode !== 'done') { wheel.flush(); mode = 'pinch'; }
  };
  const move = (p: Touch) => {
    const old = pts.get(p.id); if (!old) return;
    if (mode === 'pinch') {
      const before = two(); pts.set(p.id, p); const after = two();
      if (before.length < 2) return;
      const a = middle(before[0], before[1]), b = middle(after[0], after[1]);
      if (a.x !== b.x || a.y !== b.y || a.d !== b.d) host.pinch({ factor: b.d / a.d, cx: b.x, cy: b.y, dx: b.x - a.x, dy: b.y - a.y });
      return;
    }
    // a press that moved more than SLOP is a swipe; the distance so far counts too
    if (mode === 'press') {
      if (!start || Math.hypot(p.x - start.x, p.y - start.y) <= SLOP) return;
      stopTimer(); mode = 'swipe';
      pts.set(p.id, p); swipe(p.x - start.x, p.y - start.y);
      return;
    }
    pts.set(p.id, p);
    if (mode === 'swipe') swipe(p.x - old.x, p.y - old.y);
  };
  const end = (id: number, tapped: boolean) => {
    if (!pts.delete(id)) return;
    stopTimer();
    if (mode === 'press' && tapped && start) {
      const t = clock.now(), again = t - last.at < DOUBLE_MS && Math.hypot(start.x - last.x, start.y - last.y) < DOUBLE_PX;
      const count = again ? Math.min(3, last.count + 1) : 1;
      if (click(start, 'left', count)) { last = { at: t, x: start.x, y: start.y, count }; host.onInput?.('tap'); }
    } else if (mode === 'swipe') wheel.flush();
    mode = pts.size ? 'done' : 'none';
    if (!pts.size) start = null;
  };
  return { down, move, up: (id: number) => end(id, true), cancel: (id: number) => end(id, false), stop: () => { stopTimer(); wheel.stop(); pts.clear(); mode = 'none'; } };
}

// ---------- the phone keyboard ----------
// The hidden text field holds KEEP, so a delete key has something to delete: an empty field reports no delete on
// Android. After each input the view sets the field back to KEEP. A zero width space starts no word for the keyboard.
export const KEEP = '​';
const KEYS: Record<string, { code: string; keyCode: number }> = {
  Enter: { code: 'Enter', keyCode: 13 }, Backspace: { code: 'Backspace', keyCode: 8 }, Delete: { code: 'Delete', keyCode: 46 }, Tab: { code: 'Tab', keyCode: 9 }, Escape: { code: 'Escape', keyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 }, PageUp: { code: 'PageUp', keyCode: 33 }, PageDown: { code: 'PageDown', keyCode: 34 },
};
export const keyPress = (key: string, modifiers = 0): object[] => {
  const k = KEYS[key]; if (!k) return [];
  return [true, false].map(down => ({ type: 'key', down, key, ...k, modifiers }));
};
// A key down that the keyboard names (a hardware keyboard, and Enter and Backspace on iOS). Empty: the text comes as input.
export const keyDownMessages = (e: { key: string; isComposing: boolean; keyCode: number }, modifiers: number): object[] =>
  e.isComposing || e.keyCode === 229 ? [] : keyPress(e.key, modifiers);
// An input event of the hidden field outside a composition.
export function inputMessages(inputType: string, data: string | null): object[] {
  if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') return keyPress('Enter');
  if (inputType === 'deleteWordBackward') return keyPress('Backspace', 1);
  if (inputType === 'deleteContentForward') return keyPress('Delete');
  if (inputType.startsWith('delete')) return keyPress('Backspace');
  const text = (data || '').replaceAll(KEEP, '');
  return text ? [{ type: 'text', text }] : [];
}
