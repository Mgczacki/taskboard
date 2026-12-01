// The browser of a task (or the template browser): a screencast of one tab over /ws/browser, with its controls, and
// mouse and key input sent back to the page (server/task-browser.ts). The view can pop out into its own window; only
// one view of a browser streams at a time, so the panel shows a note meanwhile.
// Controls: in Canvas, the task panel and Settings, one 34 px row (back, forward, reload, the address with the page
// title, the tab count that opens the tab list, new tab, sound, stop, and a More menu). The pop-out window and the
// floating panel keep two rows: the tab strip and the address bar with its chips.
// A tab whose page waits for an answer (tab.dialog: alert, confirm, prompt, beforeunload) has an orange dot. Headless
// Chrome draws no box for it, so the view shows the question of the shown tab in a bar with OK and Cancel.
// The sound switch (SoundSwitch) is in both views: a browser starts muted until the user turns its sound on. It shows
// the state that the server read back from Chrome (soundState): muted and confirmed, sound on, or mute not confirmed.
// The server sends the shown tab's loading state and history ("nav"), so back, forward and reload work like Chrome's.
// New tabs and popups (server/tab-switch.ts): the server switches the view to a popup or a tab that an agent opened, and
// says so ('active' with auto). The view then shows one line with a Go back button, moves the keys and the mouse to
// the new tab, and keeps a half typed address with the old tab (drafts). A popup that closes takes the view back. A
// background tab (middle or Cmd click), and every new tab while the switch is off, comes as an 'offer': a badge and a
// button. The switch is on the Settings page, and the More menu overrides it for one browser.
// Shared sign-ins (BrowserSignins.tsx): a line when the template has none or this browser opted out, and in the More
// menu and the card of a stopped browser: save as the template, sync from the template, the opt-out, and Reset.
// Keys with Cmd: L focuses the address, R reloads, [ and ] go back and forward, V pastes, C and X copy. The other keys
// go to the page, except Cmd pressed alone. Copy: after a mouse-up or a selection key the view asks the page for its selection ("copy" with
// peek, answered by "copied") and keeps it, so the browser's own copy event can put it on the clipboard at once.
// The wheel scrolls the page under the pointer: pixels, lines and pages, Shift for sideways (browserWheel.ts).
// Keys: the view carries data-tb-browser (keys.ts BROWSER_AREA), so no Taskboard key runs while the focus is in it and
// every key goes to the page. The one exception is browserLeave (⌃⌥Esc by default), which moves the focus back to
// Taskboard: to the terminal of the same Canvas window or task panel when there is one.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { BrowserStatus, BrowserTab } from '../api';
import { api } from '../api';
import { mb } from '../runtimeText';
import { hit, keyLabel, keysText, useKeymap } from '../keys';
import { wheelBatch } from '../browserWheel';
import { SigninDialog, SigninNote, SigninWindowNote, useSharing, type SigninMode } from './BrowserSignins';
import { isApp, useAppWindow } from '../appWindow';
import { clampFloat, keepOnScreen, startFloatDrag } from '../floatWindow';
import { PopoutWindow } from './PopoutWindow';
import { AgentPointer, AgentStrip, Favicon, I, Icon, TabList, siteOf, tabName, urlParts, useBrowserView, type SoundCheck } from './browserView';

// ---------- which browsers are popped out ----------
// Pop out opens the view in its own window (/?browser=<id>, BrowserWindowPage below; an app window in the desktop app).
// The windows of this browser tell each other on the BroadcastChannel 'tb-browser-windows' which browsers have a
// window: 'open' and 'closed' from the browser window, 'who' from a page that starts, 'close' to ask a window to close.
// When the browser blocks the window, the view opens in a floating panel inside the page instead.
const popped = new Map<string, () => void>();
const subs = new Set<() => void>();
const notify = () => subs.forEach(f => f());
const usePopped = (id: string) => useSyncExternalStore(f => { subs.add(f); return () => subs.delete(f); }, () => popped.has(id));
type WinMsg = { type: 'open' | 'closed' | 'close'; id: string } | { type: 'who' };
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('tb-browser-windows') : null;
const post = (m: WinMsg) => channel?.postMessage(m);
const BROWSER_PAGE = new URLSearchParams(location.search).get('browser');
// Put it back here: ask the window to close, and show the view here at once. A window that closes itself with
// window.close() in the desktop app sends no 'closed' (its pagehide message does not arrive), so this page does not wait.
const askClose = (id: string) => () => { post({ type: 'close', id }); if (popped.delete(id)) notify(); };
channel?.addEventListener('message', (e: MessageEvent<WinMsg>) => {
  const m = e.data;
  if (m.type === 'open' && !popped.has(m.id)) { popped.set(m.id, askClose(m.id)); notify(); }
  else if (m.type === 'closed' && popped.delete(m.id)) notify();
  else if (m.type === 'close' && m.id === BROWSER_PAGE) window.close();
  else if (m.type === 'who' && BROWSER_PAGE) post({ type: 'open', id: BROWSER_PAGE });
});
if (!BROWSER_PAGE) post({ type: 'who' });

export function popOutBrowser(id: string, title: string, sub = '', autostart = false) {
  if (popped.has(id)) return;
  const q = new URLSearchParams({ browser: id, title, ...(sub ? { sub } : {}), ...(autostart ? { start: '1' } : {}) });
  const w = window.open(`/?${q}`, `tb-browser-${id}`, `popup,width=${Math.min(1280, screen.availWidth)},height=${Math.min(900, screen.availHeight)}`);
  // the desktop app opens its own window and window.open returns null; a plain browser returns null when it blocks the window
  if (w || isApp()) { popped.set(id, askClose(id)); notify(); return; }
  floatInPage(id, title, sub, autostart);
}

// The page of a browser window: only the view, with the task as the window title.
// In the Mac app the shared PopoutWindow header is the drag area, with room on the left for the native window buttons.
export function BrowserWindowPage() {
  const q = new URLSearchParams(location.search);
  const id = q.get('browser') || '', title = q.get('title') || 'Task browser', sub = q.get('sub') || '';
  useAppWindow();
  useEffect(() => {
    document.title = title;
    post({ type: 'open', id });
    const gone = () => post({ type: 'closed', id });
    addEventListener('pagehide', gone); return () => { removeEventListener('pagehide', gone); gone(); };
  }, []);
  return (
    <PopoutWindow title={title} sub={sub}>
      <BrowserView id={id} autostart={q.get('start') === '1'} floating />
    </PopoutWindow>
  );
}

let z = 300, n = 0;
function floatInPage(id: string, title: string, sub: string, autostart: boolean) {
  const host = document.createElement('div'); host.className = 'floatwin bw-float'; host.style.zIndex = String(++z);
  const k = n++ % 6;
  const at = clampFloat(Math.max(20, innerWidth - 1040 - k * 28), 70 + k * 28, 980, 40, innerWidth, innerHeight);
  Object.assign(host.style, { left: at.left + 'px', top: at.top + 'px', width: '980px', height: Math.min(720, innerHeight - 120) + 'px' });
  document.body.appendChild(host);
  const root = createRoot(host);
  const fit = () => keepOnScreen(host);
  addEventListener('resize', fit);
  const close = () => { removeEventListener('resize', fit); root.unmount(); host.remove(); popped.delete(id); notify(); };
  popped.set(id, close); notify();
  root.render(<FloatBrowser id={id} title={title} sub={sub} close={close} host={host} autostart={autostart} />);
}
function FloatBrowser({ id, title, sub, close, host, autostart }: { id: string; title: string; sub: string; close: () => void; host: HTMLElement; autostart: boolean }) {
  const [big, setBig] = useState(false);
  const toggle = () => { host.classList.toggle('big'); setBig(host.classList.contains('big')); };
  return (
    <>
      <div className="fw-h" onPointerDown={e => startFloatDrag(e, host)} onDoubleClick={toggle} onMouseDown={() => { host.style.zIndex = String(++z); }}>
        <div className="fw-t"><b>{title}</b><span>{sub}</span></div>
        <button className="bw-ib" onClick={toggle} aria-label={big ? 'Smaller window' : 'Larger window'} title="Make the window larger or smaller (double-click the title bar)">{big ? <Icon d={I.shrink} /> : <Icon d={I.grow} />}</button>
        <button className="bw-ib" onClick={close} aria-label="Put the browser back" title="Put the browser back in the task panel"><Icon d={I.close} /></button>
      </div>
      <div className="fw-b"><BrowserView id={id} autostart={autostart} floating /></div>
    </>
  );
}

// ---------- the view ----------
const MOD = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BUTTON = ['left', 'middle', 'right'] as const;
// the copy, cut and paste keys of this computer: Cmd on a Mac, Ctrl elsewhere
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const clipKey = (e: React.KeyboardEvent) => (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && ['v', 'c', 'x'].includes(e.key.toLowerCase());

// onCanvas: the task panel passes it, so the More menu can show the browser in the task's Canvas window
// remote: the name of the machine that runs the task, for the browser of a task on another machine (browser-forward.ts)
export function BrowserView({ id, title = '', autostart = false, floating = false, archived = false, isTemplate = false, onCanvas, remote }: { id: string; title?: string; autostart?: boolean; floating?: boolean; archived?: boolean; isTemplate?: boolean; onCanvas?: () => void; remote?: string }) {
  const isPopped = usePopped(id);
  if (isPopped && !floating) return (
    <div className="bw-empty"><div className="bw-card">
      <div className="bw-card-icon"><Icon d={I.popout} size={28} /></div>
      <h3>This browser is in its own window</h3>
      <div className="bw-actions"><button className="btn primary" onClick={() => popped.get(id)?.()}>Put it back here</button></div>
    </div></div>
  );
  return <Live id={id} title={title} autostart={autostart} floating={floating} archived={archived} isTemplate={isTemplate} onCanvas={onCanvas} remote={remote} />;
}

function Live({ id, title, autostart, floating, archived, isTemplate, onCanvas, remote }: { id: string; title: string; autostart: boolean; floating: boolean; archived: boolean; isTemplate: boolean; onCanvas?: () => void; remote?: string }) {
  const view = useBrowserView(id, { autostart });
  const { tabs, active, activeTab, state, setState, running, agents, muted, setMuted, soundCheck, setSoundCheck, nav, err, setErr, flash, note, framed,
    cursor, offers, setOffers, agentEvt, ask, askNote, setAskNote, askDone, userAt, scale, inWindow, switching, unsent, setUnsent, widget, setWidget,
    menu, setMenu, chooser, setChooser, downloads, setDownloads, tip, setTip, autoSwitch, followAgent, followRef, select,
    dialog, promptText, setPromptText, answer, back, forward, reload, send, selection, peek, canvas, screen, frameSize, onActive } = view;
  const [addr, setAddr] = useState('');
  const [editing, setEditing] = useState(false);
  const [pop, setPop] = useState<'tabs' | 'menu' | null>(null);
  const [signin, setSignin] = useState<SigninMode | null>(null);
  const [told, setTold] = useState('');
  // autoNote: the last switch that the server made by itself
  const [autoNote, setAutoNote] = useState<{ id: string; from: string; reason: string } | null>(null);
  const windowable = !remote && !isTemplate && id !== 'template' && !archived;
  const [dropping, setDropping] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // Zoom (Cmd or Ctrl with +, - and 0): the page gets a viewport of the view's size divided by the zoom, as with
  // Chrome's page zoom, and the view draws the frames to its own size. zoomRef is read by sendSize.
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  const toWindow = (on: boolean, force = false) => { setPop(null); setUnsent(null); send({ type: 'window', on, force }); };
  const [sharing, reloadSharing] = useSharing(id, isTemplate || archived, running);
  const setShared = (on: boolean) => api.signinShared(id, on).then(() => { reloadSharing(); setTold(on ? 'This browser gets shared sign-ins again.' : 'This browser gets no shared sign-ins now. It keeps the sign-ins it has: Reset gives an empty profile.'); }).catch(e => setErr(String(e.message || e)));
  const signinParts = !isTemplate && !archived && <>
    <SigninNote status={sharing} onMode={setSignin} onShared={on => void setShared(on)} />
    {told && <div className="banner bw-signins">{told} <button className="btn ghost" onClick={() => setTold('')}>OK</button></div>}
    {signin && <SigninDialog id={id} mode={signin} onClose={() => setSignin(null)} onDone={text => { setSignin(null); setTold(text); reloadSharing(); }} />}
  </>;
  // Keys: a hidden text field in the view has the focus, so the system's IME, dead keys, the emoji picker and dictation
  // have a text field to work in. A key that one of them takes (composition) is left to the field, and its text goes to
  // the page as a composition ('ime') and then as committed text ('text'). Every other key goes as a key event.
  const kb = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const [kbAt, setKbAt] = useState({ x: 0, y: 0 });
  const urlInput = useRef<HTMLInputElement>(null);
  const autoNoteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const root = useRef<HTMLDivElement>(null);
  // drafts: an address that the user typed into the address bar and did not go to, for each tab (with the tab's address
  // at that time). backTo: the tab that Go back returns to, so the view can give its draft the focus again.
  const drafts = useRef(new Map<string, { text: string; url: string }>());
  const backTo = useRef('');
  useEffect(() => () => clearTimeout(autoNoteTimer.current), []);

  // the page's viewport is the size of this view, so a frame fills it without bars
  const sendSize = () => { const r = screen.current?.getBoundingClientRect(), z = zoomRef.current; if (r && r.width > 100 && r.height > 100) send({ type: 'size', w: r.width / z, h: r.height / z }); };
  view.onOpen.current = sendSize;
  const setZoomTo = (z: number) => { const n = Math.round(Math.min(3, Math.max(0.5, z)) * 100) / 100; zoomRef.current = n; setZoom(n); sendSize(); note(`Zoom ${Math.round(n * 100)}%`); };
  const zoomStep = (d: number) => { const i = ZOOMS.findIndex(x => x >= zoomRef.current - 0.001); setZoomTo(d === 0 ? 1 : ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (i < 0 ? ZOOMS.length - 1 : i) + d))]); };
  useEffect(() => {
    if (!screen.current) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(sendSize, 200); });
    ro.observe(screen.current);
    return () => { ro.disconnect(); clearTimeout(timer); };
  }, [running]);

  // The view shows another tab. A half typed address stays with the old tab. After a switch by the server, the keys and
  // the mouse go to the new tab: the focus moves from the address bar to the page, but only when it was in this view.
  onActive.current = (next, auto) => {
    if (next !== active) {
      const input = urlInput.current;
      if (active && input && document.activeElement === input && addr.trim() && addr !== activeTab?.url) drafts.current.set(active, { text: addr, url: activeTab?.url || '' });
      if (auto && root.current?.contains(document.activeElement)) screen.current?.focus();
      // Go back to a tab with a draft: the draft and the focus return to the address bar (the text is set here, because
      // the focus can come before the effect below runs, and that effect does not change the field while it has focus)
      const draft = drafts.current.get(next);
      if (next === backTo.current && draft) { setAddr(draft.text); setTimeout(() => { const el = urlInput.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, 0); }
      backTo.current = '';
    }
    if (auto && !followRef.current) {
      setAutoNote({ id: next, ...auto });
      clearTimeout(autoNoteTimer.current); autoNoteTimer.current = setTimeout(() => setAutoNote(null), 10000);
    }
  };
  // the address of the shown tab, or the draft that the user left in this tab (while the tab is still at that address)
  useEffect(() => {
    if (editing) return;
    const d = drafts.current.get(active);
    if (d && d.url !== (activeTab?.url || '')) drafts.current.delete(active);
    setAddr(drafts.current.get(active)?.text ?? (activeTab?.url === 'about:blank' ? '' : activeTab?.url || ''));
  }, [active, activeTab?.url, editing]);
  // the page's select list, picker and context menu close on a click outside them, and when the tab changes
  useEffect(() => {
    if (!widget && !menu) return;
    const down = (e: PointerEvent) => { if (!(e.target as HTMLElement).closest?.('.bw-list-pop, .bw-picker, .bw-pagemenu')) { setWidget(null); setMenu(null); } };
    addEventListener('pointerdown', down, true); return () => removeEventListener('pointerdown', down, true);
  }, [widget, menu]);
  // the tab list and the More menu close on a click outside them
  useEffect(() => {
    if (!pop) return;
    const down = (e: PointerEvent) => { if (!(e.target as HTMLElement).closest?.('.bw-pop, .bw-popbtn')) setPop(null); };
    addEventListener('pointerdown', down, true); return () => removeEventListener('pointerdown', down, true);
  }, [pop]);
  const copyAddress = () => { const u = activeTab?.url; if (u) navigator.clipboard?.writeText(u).then(() => note('Copied the address'), () => note('Could not copy')); };

  // mouse and keys
  const point = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: Math.round((e.clientX - r.left) * frameSize.current.w / r.width), y: Math.round((e.clientY - r.top) * frameSize.current.h / r.height) };
  };
  // Moves go out at most once for each animation frame (the newest position). A press, a release or the wheel first
  // sends the waiting move (and a press or a release the waiting wheel), so the page gets the events in the order the
  // user made them.
  const pendingMove = useRef<{ msg: object; raf: number } | null>(null);
  const flushMove = () => { const p = pendingMove.current; if (!p) return; cancelAnimationFrame(p.raf); pendingMove.current = null; send(p.msg); };
  const mouse = (event: string, e: React.MouseEvent, clickCount = 0) => {
    if (!canvas.current) return;
    if (event !== 'mouseMoved') userAt.current = Date.now();
    const msg = { type: 'mouse', event, ...point(e), button: event === 'mouseMoved' ? (e.buttons ? 'left' : 'none') : BUTTON[e.button] || 'left', buttons: e.buttons, clickCount, modifiers: MOD(e) };
    if (event === 'mouseMoved') {
      if (pendingMove.current) pendingMove.current.msg = msg;
      else pendingMove.current = { msg, raf: requestAnimationFrame(flushMove) };
      return;
    }
    wheel.flush(); flushMove(); send(msg);
  };
  // The wheel: one message for each animation frame with the sum of the deltas in pixels (browserWheel.ts).
  const wheelRef = useRef<ReturnType<typeof wheelBatch> | null>(null);
  const wheel = wheelRef.current ??= wheelBatch(m => { flushMove(); send(m); });
  useEffect(() => () => { if (pendingMove.current) cancelAnimationFrame(pendingMove.current.raf); wheel.stop(); }, []);
  // The wheel listener is not passive (React's onWheel is), so it can stop the dashboard from scrolling. A callback ref
  // puts it on each bw-screen element that React creates, whatever made React create it. (It was an effect that ran
  // again only when `running` changed.)
  const onWheel = useRef<(e: WheelEvent) => void>(() => {});
  onWheel.current = e => { e.preventDefault(); if (canvas.current) wheel.add(e, point(e), MOD(e), frameSize.current); };
  const [wheelListener] = useState(() => (e: WheelEvent) => onWheel.current(e));
  const screenRef = useCallback((el: HTMLDivElement | null) => {
    screen.current?.removeEventListener('wheel', wheelListener);
    screen.current = el;
    el?.addEventListener('wheel', wheelListener, { passive: false });
  }, [wheelListener]);
  const focusAddress = () => { urlInput.current?.focus(); urlInput.current?.select(); };
  // Cmd shortcuts of the browser itself; returns true when the key is handled here and must not reach the page
  const shortcut = (e: React.KeyboardEvent) => {
    if (!e.metaKey || e.altKey || e.ctrlKey) return false;
    const k = e.key.toLowerCase();
    if (k === 'l') focusAddress();
    else if (k === 'r') reload();
    else if (e.key === '[') back();
    else if (e.key === ']') forward();
    else return false;
    return true;
  };
  const key = (e: React.KeyboardEvent, down: boolean) => {
    if (widget?.kind === 'select' && listKey(e, down)) return;
    if (clipKey(e)) return; // these go through the paste, copy and cut events
    if ((IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && ['=', '+', '-', '_', '0'].includes(e.key)) { e.preventDefault(); if (down) zoomStep(e.key === '0' ? 0 : e.key === '-' || e.key === '_' ? -1 : 1); return; }
    // a key that the IME or a dead key takes stays in the hidden field; its text comes with the composition events
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Dead' || e.key === 'Process') return;
    if (down && shortcut(e)) { e.preventDefault(); return; }
    if (e.metaKey && ['l', 'r', '[', ']'].includes(e.key.toLowerCase())) { e.preventDefault(); return; } // the key up of a shortcut
    // Cmd alone does not go to the page. Its key down reached Chrome as a stuck key (see keyEvent in
    // server/task-browser.ts). The Cmd shortcuts that go to the page carry the Meta bit in their modifiers.
    if (e.key === 'Meta') return;
    e.preventDefault();
    userAt.current = Date.now();
    send({ type: 'key', down, key: e.key, code: e.code, keyCode: e.keyCode, modifiers: MOD(e), ...(e.getModifierState('AltGraph') ? { altGraph: true } : {}) });
    if (!down && (e.shiftKey || e.metaKey || e.altKey)) peek(); // Shift+Arrow, Cmd+A and the like change the selection
  };
  // The keys of an open select list: Up and Down move, Enter chooses, Escape closes. listAt is the marked row.
  const [listAt, setListAt] = useState(-1);
  useEffect(() => { setListAt(widget?.kind === 'select' ? widget.selectedIndex : -1); }, [widget]);
  const choose = (value: string | number) => { view.choose(value); kb.current?.focus({ preventScroll: true }); };
  const listKey = (e: React.KeyboardEvent, down: boolean) => {
    if (!widget || widget.kind !== 'select' || !['ArrowDown', 'ArrowUp', 'Enter', 'Escape', ' '].includes(e.key)) return false;
    e.preventDefault();
    if (!down) return true;
    const opts = widget.options, step = (d: number) => { let i = listAt; for (let k = 0; k < opts.length; k++) { i = Math.max(0, Math.min(opts.length - 1, i + d)); if (!opts[i].disabled) break; } setListAt(i); };
    if (e.key === 'ArrowDown') step(1); else if (e.key === 'ArrowUp') step(-1);
    else if (e.key === 'Escape') setWidget(null);
    else if (listAt >= 0 && !opts[listAt]?.disabled) choose(listAt);
    return true;
  };
  // a point or a box of the page (CSS pixels, like frameSize) in pixels of the view
  const toView = (x: number, y: number) => { const r = screen.current?.getBoundingClientRect(), f = frameSize.current; return r && f.w ? { x: x * r.width / f.w, y: y * r.height / f.h } : { x, y }; };
  // files for the page's file chooser, or dropped on the view: posted first (api.browserUpload), then named by their ids
  const sendFiles = async (list: File[], drop?: { x: number; y: number }) => {
    if (!list.length) return;
    try {
      const uploads = [];
      for (const f of list.slice(0, 20)) uploads.push((await api.browserUpload(id, f, f.name)).id);
      send({ type: 'files', uploads, ...(drop ? { drop: true, ...drop } : {}) });
      note(list.length === 1 ? `Sent ${list[0].name}` : `Sent ${list.length} files`);
    } catch (e) { setErr(`The file did not reach the page: ${(e as Error).message || e}`); }
  };
  const menuAction = async (what: string) => { if (!menu) return; await view.menuAction(what); kb.current?.focus({ preventScroll: true }); };
  // The hidden field follows the last click, so the IME shows its candidate list near the place that the user types in.
  const moveKb = (e: React.MouseEvent) => { const r = screen.current?.getBoundingClientRect(); if (r) setKbAt({ x: Math.round(e.clientX - r.left), y: Math.round(e.clientY - r.top) }); };
  // A paste: plain text, HTML and the first image, which the server puts on the page's clipboard and pastes there, so the
  // page gets a real paste event (server/task-browser.ts paste). The image goes as a PNG upload first.
  const pasteFrom = async (dt: DataTransfer) => {
    const text = dt.getData('text/plain'), html = dt.getData('text/html');
    const file = [...dt.files].find(f => f.type.startsWith('image/'));
    let image = '';
    if (file) {
      try {
        const bm = await createImageBitmap(file), c = document.createElement('canvas');
        c.width = bm.width; c.height = bm.height; c.getContext('2d')?.drawImage(bm, 0, 0); bm.close();
        const png = await new Promise<Blob | null>(r => c.toBlob(r, 'image/png'));
        if (png) image = (await api.browserUpload(id, png, 'pasted.png')).id;
      } catch (e) { note(`Could not paste the image: ${(e as Error).message || e}`); }
    }
    // the socket takes messages up to 1 MB
    if (text || html || image) send({ type: 'paste', text: text.slice(0, 300000), html: html.slice(0, 400000), image });
  };
  const copy = (e: React.ClipboardEvent, cut: boolean) => {
    e.preventDefault();
    e.clipboardData.setData('text/plain', selection.current);
    note(selection.current ? (cut ? 'Cut' : 'Copied') : 'Nothing selected');
    send({ type: 'copy', cut });
  };

  // browserLeave: the page got the keydown of ⌃ and ⌥ before the key, so release them there, then move the focus out
  const [inside, setInside] = useState(false);
  useKeymap();
  const leave = (e: React.KeyboardEvent) => {
    if (!hit(e.nativeEvent, 'browserLeave')) return;
    e.preventDefault(); e.stopPropagation();
    for (const [key, code, keyCode] of [['Control', 'ControlLeft', 17], ['Alt', 'AltLeft', 18], ['Shift', 'ShiftLeft', 16]] as const) send({ type: 'key', down: false, key, code, keyCode, modifiers: 0 });
    leaveBrowser(e.currentTarget as HTMLElement);
  };
  const go = () => { drafts.current.delete(active); setEditing(false); if (addr.trim()) send({ type: 'nav', action: 'go', url: addr.trim() }); screen.current?.focus(); };
  const toggleFollow = () => { if (view.toggleFollow()) setAutoNote(null); };
  const goBack = () => { if (!autoNote) return; backTo.current = autoNote.from; setAutoNote(null); select(autoNote.from); };
  const startNow = () => { setErr(''); send({ type: 'start' }); };

  // A start that runs (state.starting): its time, and after 15 s a note that the computer is slow. A start can take up to
  // starting.limitSeconds; it fails earlier only when Chrome exits.
  const starting = state?.starting;
  const lowMemory = state?.systemMemory?.low ? state.systemMemory : null;
  const memoryNote = lowMemory && <div className="banner bw-warn">Little memory is free: {lowMemory.availablePct}% of {mb(lowMemory.totalMb)} ({mb(lowMemory.availableMb)}). A task browser uses about 450 MB, and Chrome starts slowly when memory is low. Stop browsers or test servers that you do not need.</div>;
  if (running === false && starting) return (
    <div className="bw-empty"><div className="bw-card">
      <div className="bw-card-icon"><span className="bw-spin bw-spin-l" /></div>
      <h3>{isTemplate ? 'The template browser is starting' : 'The browser is starting'} ({starting.seconds} s)</h3>
      <p>{starting.seconds < 15 ? 'Chrome usually starts in about 1 s.'
        : `Chrome is slow to start. This happens when the computer is busy or has little free memory. Taskboard waits up to ${starting.limitSeconds} s while the Chrome process runs, and starts no second Chrome.`}</p>
      {memoryNote}
    </div></div>
  );
  if (running === false && state?.unresponsive) return (
    <div className="bw-empty"><div className="bw-card">
      <div className="bw-card-icon"><Icon d={I.globe} size={28} /></div>
      <h3>Chrome is open but did not answer</h3>
      <p>Taskboard found Chrome on this browser profile. Retry waits for that process, then ends it if it still does not answer.</p>
      <div className="bw-actions"><button className="btn primary" onClick={startNow}>Retry</button></div>
      {memoryNote}
      {err && <div className="banner">{err}</div>}
    </div></div>
  );
  // the last start failed (error), or Chrome ended by itself after its start (exited)
  const failed = !!state?.error && !archived;
  if (running === false) return (
    <div className="bw-empty"><div className="bw-card">
      <div className="bw-card-icon"><Icon d={I.globe} size={28} /></div>
      <h3>{archived ? 'The browser is closed' : failed ? (state?.exited ? 'Chrome stopped by itself' : 'The browser did not start') : isTemplate ? 'The template browser is closed' : state?.suspended ? 'The browser is closed while the task is suspended' : state?.idleStopped ? 'The browser stopped because nobody used it' : 'The browser is not running'}</h3>
      <p>{archived ? 'The task is archived. The profile is kept until the task is removed.'
        : failed ? (state?.exited ? 'It starts again when the agent uses it, or when you start it.' : 'An agent that called a browser tool got the same reason. Retry starts Chrome again.')
        : isTemplate ? 'Sign in here once. New task browsers copy this profile.'
        : state?.suspended ? 'It opens again when the task resumes.'
        : state?.idleStopped ? `No agent used it and no one viewed it for ${state.idleStopMinutes} minutes${state.stoppedAt ? `, so it stopped at ${new Date(state.stoppedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}. It starts again when the agent uses it, or when you start it.`
        : 'Opening this tab does not start it. It starts when the agent uses it, or when you start it.'}</p>
      {!archived && <div className="bw-actions">
        <button className="btn primary" onClick={startNow}>{failed && !state?.exited ? 'Retry' : isTemplate ? 'Open the template browser' : 'Start the browser'}</button>
        <SoundSwitch id={id} muted={muted} check={soundCheck} labeled onChange={setMuted} onDone={s => { setState(s); setMuted(s.muted); setSoundCheck({ state: s.soundState ?? null, reason: s.soundReason }); }} onError={setErr} />
      </div>}
      {!!state?.tabs.length && <div className="bw-saved">
        <div className="bw-saved-h">Opens at the next start</div>
        {state.tabs.map(t => <div key={t.id} className="bw-saved-row" title={t.url}><Favicon tab={t} /><span>{t.url}</span></div>)}
      </div>}
      {failed && <div className="banner">{state!.error}{state!.errorAt && !state!.exited && <span className="bw-when"> ({new Date(state!.errorAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })})</span>}</div>}
      {failed && !!state?.errorLines?.length && <div className="bw-saved">
        <div className="bw-saved-h">Last lines of chrome.log</div>
        <pre className="bw-log">{state.errorLines.join('\n')}</pre>
      </div>}
      {!archived && memoryNote}
      {err && err !== state?.error && <div className="banner">{err}</div>}
      {signinParts}
      {!isTemplate && state && <div className="bw-card-foot">
        <span>{state.profile ? `Profile ${state.copiedFromTemplate ? `copied from the template on ${new Date(state.copiedFromTemplate).toLocaleDateString()}` : 'without a template copy'}${state.syncedAt ? `, synced on ${new Date(state.syncedAt).toLocaleDateString()}` : ''}.` : state.noShared ? 'The first start makes an empty profile.' : 'The first start copies the template profile.'}</span>
        {!archived && <label className="bw-share" title="Off: this browser does not copy the template, cannot sync, and is not part of live sharing. Use this for tasks that open untrusted pages."><input type="checkbox" checked={!state.noShared} onChange={e => void setShared(e.target.checked)} /> Shared sign-ins</label>}
      </div>}
      {!isTemplate && state?.profile && !archived && <div className="bw-actions bw-signin-actions">
        {!state.noShared && <button className="btn ghost" onClick={() => setSignin('sync')} title="Add the template's cookies of the sites you choose. This browser keeps its own state.">Sync sign-ins from the template</button>}
        <button className="btn ghost" onClick={() => setSignin('save')} title="Copy the sign-ins and site data of this browser into the template, for new tasks">Use this browser's sign-ins for new tasks</button>
        <button className="btn ghost danger" onClick={() => setSignin('reset')} title={state.noShared ? 'Delete the profile of this task browser. The next start makes an empty profile.' : "Delete this task's profile and copy the template again. The task loses its own sign-ins."}>{state.noShared ? 'Reset to an empty profile' : 'Reset from template'}</button>
      </div>}
    </div></div>
  );

  const parts = urlParts(addr);
  const compact = !floating;
  const pageTitle = activeTab && activeTab.title && activeTab.title !== activeTab.url ? activeTab.title : '';
  const waiting = tabs.some(t => t.dialog);
  const navButtons = <>
    <button className="bw-ib" onClick={back} disabled={!nav.canBack} aria-label="Back" title="Back (⌘[)"><Icon d={I.back} /></button>
    <button className="bw-ib" onClick={forward} disabled={!nav.canForward} aria-label="Forward" title="Forward (⌘])"><Icon d={I.forward} /></button>
    <button className="bw-ib" onClick={reload} aria-label={nav.loading ? 'Stop loading' : 'Reload'} title={nav.loading ? 'Stop loading' : 'Reload (⌘R)'}><Icon d={nav.loading ? I.stop : I.reload} /></button>
  </>;
  // In the compact row the address shows the page title and the host until the field has the focus.
  const address = (
    <div className={`bw-addr ${editing ? 'editing' : ''}`} onClick={() => !editing && focusAddress()}>
      <span className={`bw-site ${parts.secure ? 'secure' : ''}`} title={parts.secure === null ? '' : parts.secure ? 'The connection uses HTTPS' : 'The connection is not secure'}>
        <Icon d={parts.secure === false ? I.info : parts.secure ? I.lock : I.globe} size={14} />
      </span>
      <input ref={urlInput} className="bw-url" value={addr} placeholder="Search or type an address" aria-label="Address"
        onFocus={e => { setEditing(true); setPop(null); e.target.select(); }} onBlur={() => setEditing(false)} onChange={e => setAddr(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') go(); if (e.key === 'Escape') { drafts.current.delete(active); setEditing(false); setAddr(activeTab?.url || ''); screen.current?.focus(); } }} spellCheck={false} />
      {!editing && addr && (compact && pageTitle
        ? <span className="bw-urlview" aria-hidden="true" title={addr}><span className="bw-ttl">{pageTitle}</span>{parts.host && <span className="dim">{parts.host}</span>}</span>
        : <span className="bw-urlview" aria-hidden="true"><span className="dim">{parts.scheme}</span>{parts.host}<span className="dim">{parts.rest}</span></span>)}
      {compact && !editing && addr && <button className="bw-cp" onMouseDown={e => e.preventDefault()} onClick={e => { e.stopPropagation(); copyAddress(); }} aria-label="Copy the address" title="Copy the address"><Icon d={I.copy} size={13} /></button>}
    </div>
  );
  const popOut = () => { setPop(null); popOutBrowser(id, title || (isTemplate ? 'Template browser' : 'Task browser'), isTemplate ? 'Sign in here. New task browsers copy this profile.' : ''); };
  const stopButton = <button className="bw-ib danger" onClick={() => send({ type: 'stop' })} aria-label={isTemplate ? 'Close the template browser' : 'Stop the browser'} title={isTemplate ? 'Close the template browser. New task browsers can copy it only when it is closed.' : 'Stop the browser. Its pages open again at the next start.'}><Icon d={I.power} /></button>;
  const sound = <SoundSwitch id={id} muted={muted} check={soundCheck} onChange={setMuted} onDone={s => { setMuted(s.muted); setSoundCheck({ state: s.soundState ?? null, reason: s.soundReason }); }} onError={setErr} />;
  // new tabs that did not take the view: a button that shows the newest one, with the number of them
  const offered = offers.filter(o => o !== active && tabs.some(t => t.id === o));
  const newest = tabs.find(t => t.id === offered[offered.length - 1]);
  const offerButton = newest && <button className="bw-chip bw-offer" onClick={() => { setOffers([]); select(newest.id); }} title={`Show the new tab: ${newest.url}${offered.length > 1 ? `. ${offered.length} new tabs are waiting.` : ''}`}>
    <i className="bw-new" />New tab: <span className="bw-offer-t">{tabName(newest)}</span>{offered.length > 1 && <b>+{offered.length - 1}</b>}
  </button>;
  const noteTab = autoNote && tabs.find(t => t.id === autoNote.id);
  const fromTab = autoNote && tabs.find(t => t.id === autoNote.from);
  const windowLine = (unsent || switching !== null) && <div className="bw-agentline both" role="status">
    {switching !== null ? <span className="bw-what"><span className="bw-spin" /> {switching ? 'Opening the browser in its own window. The pages load again.' : 'Moving the browser back here. The pages load again.'}</span>
      : <><span className="bw-what">{unsent!.fields} {unsent!.fields === 1 ? 'field has' : 'fields have'} text that is not sent yet. The pages load again, and that text is lost.</span>
        <button className="btn" onClick={() => toWindow(unsent!.on, true)}>{unsent!.on ? 'Open in a window anyway' : 'Move back anyway'}</button>
        <button className="btn ghost" onClick={() => setUnsent(null)}>Cancel</button></>}
  </div>;
  const agentLine = <AgentStrip evt={agentEvt} ask={ask} note={askNote} setNote={setAskNote} userAt={userAt} onWindow={windowable && !inWindow ? () => toWindow(true) : undefined}
    onDone={askDone} />;
  const switchedLine = autoNote && autoNote.id === active && <div className="bw-switched" role="status">
    <span className="bw-switched-t">{autoNote.reason === 'back' ? <>The tab closed. Back to <b>{noteTab ? tabName(noteTab) : 'the earlier tab'}</b>.</> : <>Switched to the new tab: <b>{noteTab ? tabName(noteTab) : 'loading…'}</b></>}</span>
    {autoNote.reason !== 'back' && fromTab && <button className="btn ghost" onClick={goBack} title={`Show ${tabName(fromTab)} again`}>Go back</button>}
    <button className="bw-ib" onClick={() => setAutoNote(null)} aria-label="Hide this line" title="Hide this line"><Icon d={I.close} size={13} /></button>
  </div>;
  // a restart gives a sharp picture when the browser runs with fewer pixels than this screen has (the pages reopen)
  const rescale = Math.abs(scale.want - scale.now) > 0.1 && !isTemplate;
  const restartScale = () => { setPop(null); send({ type: 'restartScale' }); };
  const autoSwitchItem = <button className="bw-mi" role="menuitemcheckbox" aria-checked={autoSwitch.on} onClick={() => { setPop(null); send({ type: 'autoSwitch', on: !autoSwitch.on }); }}>
    <Icon d={autoSwitch.on ? I.popout : I.close} size={15} /><span>Switch to new tabs and popups: {autoSwitch.on ? 'on' : 'off'}<small>{autoSwitch.own ? 'Set for this browser. Click to change.' : 'From Settings. Click to change for this browser.'}</small></span>
  </button>;
  const followButton = !isTemplate && <button className={`bw-follow ${followAgent ? 'on' : ''}`} type="button" onClick={toggleFollow} aria-pressed={followAgent} title={followAgent ? 'Following the agent. Selecting another tab turns this off.' : 'Show the tab and page the agent uses. Selecting another tab turns this off.'}>Follow agent: {followAgent ? 'On' : 'Off'}</button>;
  return (
    <div ref={root} className={`bw ${inside ? 'kb' : ''} ${compact ? 'compact' : ''}`} data-tb-browser="" onKeyDownCapture={leave} onFocus={() => setInside(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setInside(false); }}>
      {compact ? (
        <div className="bw-bar bw-row">
          {navButtons}
          {address}
          {flash && <span className="bw-chip flash">{flash}</span>}
          {zoom !== 1 && <button className="bw-chip" onClick={() => setZoomTo(1)} title="Zoom of this view. Click for 100%.">{Math.round(zoom * 100)}%</button>}
          <button className={`bw-tabsbtn bw-popbtn ${pop === 'tabs' ? 'on' : ''}`} onClick={() => setPop(p => p === 'tabs' ? null : 'tabs')} aria-expanded={pop === 'tabs'} aria-label={`All ${tabs.length} tabs`} title={`All ${tabs.length} tabs${waiting ? '. A page waits for an answer.' : ''}`}>
            <b>{tabs.length}</b><Icon d={I.down} size={12} />{waiting ? <i className="bw-ask" /> : offered.length > 0 && <i className="bw-new" />}
          </button>
          {offerButton}
          {followButton}
          <button className="bw-ib" onClick={() => send({ type: 'new', url: 'about:blank' })} aria-label="New tab" title="New tab"><Icon d={I.plus} /></button>
          {sound}
          {stopButton}
          <button className={`bw-ib bw-popbtn bw-more ${pop === 'menu' ? 'on' : ''}`} onClick={() => setPop(p => p === 'menu' ? null : 'menu')} aria-expanded={pop === 'menu'} aria-label="More" title="More: copy the address, pop out, memory, keys">
            <Icon d={I.more} weight={3} />{agents > 0 && <i className="bw-agent" />}
          </button>
          {nav.loading && <div className="bw-progress" />}
          {pop === 'tabs' && <TabList tabs={tabs} active={active} name={tabName} offered={offered}
            onSelect={t => { setPop(null); select(t); screen.current?.focus(); }}
            onClose={t => send({ type: 'close', id: t })} onNew={() => { setPop(null); send({ type: 'new', url: 'about:blank' }); }}
            onDone={() => { setPop(null); screen.current?.focus(); }} />}
          {pop === 'menu' && <div className="bw-pop bw-menu" role="menu">
            {activeTab?.url && activeTab.url !== 'about:blank' && <button className="bw-mi" role="menuitem" onClick={() => { setPop(null); copyAddress(); }}><Icon d={I.copy} size={15} /><span>Copy the address</span></button>}
            <button className="bw-mi" role="menuitem" onClick={popOut}><Icon d={I.popout} size={15} /><span>Pop out<small>Show the browser in its own window</small></span></button>
            {onCanvas && <button className="bw-mi" role="menuitem" onClick={() => { setPop(null); onCanvas(); }}><Icon d={I.canvas} size={15} /><span>Show on Canvas<small>Above the terminal of this task</small></span></button>}
            {autoSwitchItem}
            {windowable && !inWindow && <button className="bw-mi" role="menuitem" onClick={() => toWindow(true)}><Icon d={I.popout} size={15} /><span>Open in a window<small>A normal Chrome window on this computer, with the same profile and tabs. For passkeys, password managers and hard sign-ins. The pages load again.</small></span></button>}
            {rescale && <button className="bw-mi" role="menuitem" onClick={restartScale}><Icon d={I.reload} size={15} /><span>Restart for a sharp picture<small>The browser runs with {scale.now} pixel{scale.now === 1 ? '' : 's'} for each point; this screen wants {scale.want}. The pages open again.</small></span></button>}
            <div className="bw-msep" />
            {!isTemplate && !archived && <>
              {!sharing?.noShared && <button className="bw-mi" role="menuitem" onClick={() => { setPop(null); setSignin('sync'); }}><Icon d={I.reload} size={15} /><span>Sync sign-ins from the template<small>Adds its cookies for the sites you choose</small></span></button>}
              <button className="bw-mi" role="menuitem" onClick={() => { setPop(null); setSignin('save'); }}><Icon d={I.copy} size={15} /><span>Use this browser's sign-ins for new tasks<small>Copies them into the template</small></span></button>
              <button className="bw-mi" role="menuitemcheckbox" aria-checked={!sharing?.noShared} onClick={() => { setPop(null); void setShared(!!sharing?.noShared); }}><Icon d={sharing?.noShared ? I.close : I.lock} size={15} /><span>Shared sign-ins: {sharing?.noShared ? 'off' : 'on'}<small>{sharing?.noShared ? 'Click to get the template and live sign-ins' : 'Click to turn off, for untrusted pages'}</small></span></button>
              <button className="bw-mi danger" role="menuitem" onClick={() => { setPop(null); setSignin('reset'); }}><Icon d={I.stop} size={15} /><span>{sharing?.noShared ? 'Reset to an empty profile' : 'Reset from template'}<small>Deletes this browser's own sign-ins</small></span></button>
              <div className="bw-msep" />
            </>}
            {!isTemplate && !remote && <BrowserMemory id={id} row />}
            {remote && <div className="bw-minfo" title="The Chrome of this task runs on the other machine. Its picture and your input go through this Taskboard.">This browser runs on {remote}</div>}
            {agents > 0 && <div className="bw-minfo"><i className="bw-agent in" />An agent is connected to this browser</div>}
            {keyLabel('browserLeave') && <div className="bw-minfo" title="While the focus is in this browser, every key goes to the page, also ⌘ and ⌃ keys."><kbd>{keyLabel('browserLeave')}</kbd> gives the keys back to Taskboard</div>}
          </div>}
        </div>
      ) : <>
        <div className="bw-tabs" onDoubleClick={e => { if (e.target === e.currentTarget) send({ type: 'new', url: 'about:blank' }); }}>
          {tabs.map(t => (
            <div key={t.id} className={`bw-tab ${t.id === active ? 'on' : ''} ${offered.includes(t.id) ? 'new' : ''}`} onClick={() => select(t.id)}
              onAuxClick={e => { if (e.button === 1) { e.preventDefault(); send({ type: 'close', id: t.id }); } }} title={t.title ? `${t.title}\n${t.url}` : t.url}>
              {t.id === active && nav.loading ? <span className="bw-spin" aria-label="Loading" /> : <Favicon tab={t} />}
              {t.dialog ? <i className="bw-ask" title="This page waits for an answer" /> : offered.includes(t.id) && <i className="bw-new" title="A new tab" />}
              <span className="t">{tabName(t)}</span>
              <button className="bw-x" onClick={e => { e.stopPropagation(); send({ type: 'close', id: t.id }); }} aria-label="Close this tab" title="Close this tab (middle-click)"><Icon d={I.close} size={12} /></button>
            </div>
          ))}
          <button className="bw-ib bw-newtab" onClick={() => send({ type: 'new', url: 'about:blank' })} aria-label="New tab" title="New tab"><Icon d={I.plus} /></button>
          {offerButton}
          {followButton}
          <button className={`bw-ib bw-auto ${autoSwitch.on ? 'on' : ''}`} onClick={() => send({ type: 'autoSwitch', on: !autoSwitch.on })} aria-pressed={autoSwitch.on} aria-label="Switch to new tabs and popups" title={`Switch to new tabs and popups: ${autoSwitch.on ? 'on' : 'off'} (${autoSwitch.own ? 'set for this browser' : 'from Settings'}). Click to change for this browser.`}><Icon d={I.popout} size={14} /></button>
        </div>
        <div className="bw-bar">
          {navButtons}
          {address}
          <div className="bw-side">
            {flash && <span className="bw-chip flash">{flash}</span>}
            {zoom !== 1 && <button className="bw-chip" onClick={() => setZoomTo(1)} title="Zoom of this view. Click for 100%.">{Math.round(zoom * 100)}%</button>}
            {keyLabel('browserLeave') && <span className="bw-chip bw-leave" title={`While the focus is in this browser, every key goes to the page, also ⌘ and ⌃ keys. Press ${keysText('browserLeave')} to give the keys back to Taskboard.`}><kbd>{keyLabel('browserLeave')}</kbd> leaves</span>}
            {remote && <span className="bw-chip" title="The Chrome of this task runs on the other machine. Its picture and your input go through this Taskboard.">On {remote}</span>}
            {agents > 0 && <span className="bw-chip agent" title="An agent is connected to this browser through its task-browser tools"><i />Agent</span>}
            {!isTemplate && !remote && <BrowserMemory id={id} />}
            {rescale && <button className="bw-chip" onClick={restartScale} title={`The browser runs with ${scale.now} pixel(s) for each point; this screen wants ${scale.want}. A restart opens the pages again.`}>Restart for a sharp picture</button>}
            {sound}
            {windowable && !inWindow && <button className="btn ghost" onClick={() => toWindow(true)} title="A normal Chrome window on this computer, with the same profile and tabs. For passkeys, password managers and hard sign-ins. The pages load again.">Open in a window</button>}
            {!floating && <button className="bw-ib" onClick={popOut} aria-label="Pop out" title="Show the browser in its own window"><Icon d={I.popout} /></button>}
            {stopButton}
          </div>
          {nav.loading && <div className="bw-progress" />}
        </div>
      </>}
      {switchedLine}
      {windowLine}
      {agentLine}
      {chooser && <div className="bw-agentline both" role="status">
        <span className="bw-what">The page asks for {chooser.multiple ? 'files' : 'a file'}.</span>
        <button className="btn primary" onClick={() => fileInput.current?.click()}>Choose {chooser.multiple ? 'files' : 'a file'}…</button>
        <button className="btn ghost" onClick={() => setChooser(null)}>Cancel</button>
        <input ref={fileInput} type="file" multiple={chooser.multiple} hidden onChange={e => { const list = [...(e.target.files || [])]; e.target.value = ''; setChooser(null); void sendFiles(list); }} />
      </div>}
      {downloads.some(d => !d.old && !d.hidden) && <div className="bw-downloads" role="status">
        {downloads.filter(d => !d.old && !d.hidden).slice(-3).map(d => <span key={d.guid} className="bw-dl">
          <Icon d={I.down} size={13} /><span className="bw-dl-n" title={d.url}>{d.name}</span>
          {d.state === 'completed' ? <a className="btn ghost" href={`/api/tasks/${encodeURIComponent(id)}/browser/downloads/${encodeURIComponent(d.guid)}`} download={d.name}>Save</a> : <span className="dim">{d.state === 'canceled' ? 'canceled' : 'downloading…'}</span>}
          <button className="bw-ib" onClick={() => setDownloads(prev => prev.map(x => x.guid === d.guid ? { ...x, hidden: true } : x))} aria-label="Hide this download" title="Hide this download"><Icon d={I.close} size={12} /></button>
        </span>)}
      </div>}
      {dialog && <div className="bw-dialog" role="alertdialog" aria-label="The page waits for an answer">
        <i className="bw-ask in" />
        <span className="bw-dialog-t"><b>{dialog.type === 'beforeunload' ? 'Leave this page?' : dialog.type === 'alert' ? 'The page says:' : 'The page asks:'}</b> {dialog.message}</span>
        {dialog.type === 'prompt' && <input className="bw-dialog-in" value={promptText} onChange={e => setPromptText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') answer(true); if (e.key === 'Escape') answer(false); }} aria-label="Answer" />}
        <button className="btn primary" onClick={() => answer(true)}>{dialog.type === 'beforeunload' ? 'Leave' : 'OK'}</button>
        {dialog.type !== 'alert' && <button className="btn" onClick={() => answer(false)}>{dialog.type === 'beforeunload' ? 'Stay' : 'Cancel'}</button>}
      </div>}
      {err && <div className="banner">{err} <button className="btn ghost" onClick={() => setErr('')}>OK</button></div>}
      {signinParts}
      {!isTemplate && !archived && !remote && !inWindow && <SigninWindowNote id={id} tab={activeTab} status={sharing} reload={reloadSharing} onGo={url => send({ type: 'nav', action: 'go', url })} />}
      <div className={`bw-screen ${framed ? 'framed' : ''} ${inWindow ? 'inwin' : ''} ${dropping ? 'dropping' : ''}`} ref={screenRef} tabIndex={0}
        onFocus={e => { if (e.target === e.currentTarget) kb.current?.focus({ preventScroll: true }); }}
        onMouseDown={e => { e.preventDefault(); kb.current?.focus({ preventScroll: true }); moveKb(e); mouse('mousePressed', e, e.detail || 1); }}
        onMouseUp={e => { mouse('mouseReleased', e, e.detail || 1); peek(); }}
        onMouseMove={e => mouse('mouseMoved', e)}
        onMouseLeave={() => setTip(null)}
        onContextMenu={e => e.preventDefault()} style={{ cursor }}
        onKeyDown={e => key(e, true)} onKeyUp={e => key(e, false)}
        onPaste={e => { e.preventDefault(); void pasteFrom(e.clipboardData); }}
        onDragOver={e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDropping(true); } }}
        onDragLeave={() => setDropping(false)}
        onDrop={e => { if (!e.dataTransfer.files.length) return; e.preventDefault(); setDropping(false); void sendFiles([...e.dataTransfer.files], point(e)); }}
        onCopy={e => copy(e, false)} onCut={e => copy(e, true)}>
        <canvas ref={canvas} />
        {agentEvt && <AgentPointer evt={agentEvt} frame={frameSize.current} active={active} />}
        {tip && <Tooltip tip={tip} at={toView(tip.x, tip.y)} />}
        {widget?.kind === 'select' && (() => { const p = toView(widget.rect.x, widget.rect.y + widget.rect.h), w = toView(widget.rect.w, 0).x; return (
          <div className="bw-list-pop" role="listbox" aria-label="Choices of the select box" style={{ left: p.x, top: p.y, minWidth: Math.max(120, w) }} onMouseDown={e => e.stopPropagation()}>
            {widget.options.map((o, i) => <div key={i} role="option" aria-selected={i === widget.selectedIndex} aria-disabled={o.disabled}
              className={`bw-opt ${i === listAt ? 'sel' : ''} ${o.disabled ? 'off' : ''} ${i === widget.selectedIndex ? 'on' : ''}`}
              onMouseEnter={() => !o.disabled && setListAt(i)} onClick={() => !o.disabled && choose(i)}>
              {o.group && (i === 0 || widget.options[i - 1].group !== o.group) && <div className="bw-optgroup">{o.group}</div>}{o.text || ' '}</div>)}
          </div>); })()}
        {widget?.kind === 'input' && (() => { const p = toView(widget.rect.x, widget.rect.y); return (
          <input className="bw-picker" type={widget.inputType} defaultValue={widget.value} min={widget.min || undefined} max={widget.max || undefined} step={widget.step || undefined} style={{ left: p.x, top: p.y }}
            ref={el => { if (el && !el.dataset.opened) { el.dataset.opened = '1'; el.focus(); try { el.showPicker(); } catch { /* the view shows the field itself */ } } }}
            onMouseDown={e => e.stopPropagation()} onChange={e => { if (widget.inputType === 'color' || e.target.value) choose(e.target.value); }}
            onKeyDown={e => { e.stopPropagation(); if (e.key === 'Escape') setWidget(null); if (e.key === 'Enter') choose((e.target as HTMLInputElement).value); }} onBlur={() => setTimeout(() => setWidget(w => w?.kind === 'input' ? null : w), 300)} />); })()}
        {menu && (() => { const p = toView(menu.x, menu.y); return (
          <div className="bw-pop bw-menu bw-pagemenu" role="menu" style={{ left: p.x, top: p.y }} onMouseDown={e => e.stopPropagation()}>
            {menu.href && <><button className="bw-mi" role="menuitem" onClick={() => void menuAction('open')}><span>Open the link in a new tab</span></button><button className="bw-mi" role="menuitem" onClick={() => void menuAction('copyLink')}><span>Copy the link address</span></button><div className="bw-msep" /></>}
            {menu.src && <><button className="bw-mi" role="menuitem" onClick={() => void menuAction('openImage')}><span>Open the image in a new tab</span></button><button className="bw-mi" role="menuitem" onClick={() => void menuAction('copyImage')}><span>Copy the image address</span></button><div className="bw-msep" /></>}
            {menu.selection && <button className="bw-mi" role="menuitem" onClick={() => void menuAction('copy')}><span>Copy</span></button>}
            <button className="bw-mi" role="menuitem" onClick={() => void menuAction('paste')}><span>Paste</span></button>
            <div className="bw-msep" />
            <button className="bw-mi" role="menuitem" disabled={!nav.canBack} onClick={() => void menuAction('back')}><span>Back</span></button>
            <button className="bw-mi" role="menuitem" disabled={!nav.canForward} onClick={() => void menuAction('forward')}><span>Forward</span></button>
            <button className="bw-mi" role="menuitem" onClick={() => void menuAction('reload')}><span>Reload</span></button>
          </div>); })()}
        {inWindow && <div className="bw-wincover" onMouseDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}><div className="bw-card">
          <h3>The browser is in its own window</h3>
          <p>Use it there, on this computer. The agent works in the same window. Back to the panel, or closing the window, brings the browser back here with the same tabs and sign-ins.</p>
          <div className="bw-actions"><button className="btn" onClick={() => send({ type: 'showWindow' })}>Show the window</button><button className="btn primary" onClick={() => toWindow(false)}>Back to the panel</button></div>
        </div></div>}
        <textarea ref={kb} className="bw-kb" style={{ left: kbAt.x, top: kbAt.y }} aria-label="Keyboard input for the page" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} tabIndex={-1}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionUpdate={e => send({ type: 'ime', text: e.data || '' })}
          onCompositionEnd={e => { composing.current = false; send({ type: 'text', text: e.data || '' }); e.currentTarget.value = ''; }}
          onInput={e => { const ne = e.nativeEvent as InputEvent; if (!composing.current && !ne.isComposing && ne.data) send({ type: 'text', text: ne.data }); if (!composing.current) e.currentTarget.value = ''; }} />
        {!framed && <div className="bw-wait"><span className="bw-spin" />{running === null ? 'Connecting…' : 'Waiting for the page…'}</div>}
      </div>
    </div>
  );
}

// Move the focus out of a browser view: to the terminal of the same Canvas window or task panel, or else to nothing.
export function leaveBrowser(from: HTMLElement) {
  (document.activeElement as HTMLElement | null)?.blur?.();
  const term = from.closest('[data-win], .drawer')?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
  term?.focus();
}
// The memory of a task browser (its footprint, from GET /api/runtime), read every 4 s while the view is open.
function BrowserMemory({ id, row = false }: { id: string; row?: boolean }) {
  const [memMb, setMemMb] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => api.runtime([id]).then(r => { if (live) setMemMb(r.items.find(i => i.kind === 'browser')?.memMb ?? null); }).catch(() => {});
    void read(); const timer = setInterval(read, 4000);
    return () => { live = false; clearInterval(timer); };
  }, [id]);
  if (memMb !== null && row) return <div className="bw-minfo" title="Memory of all Chrome processes of this browser, counted like Activity Monitor does (footprint)">Memory {mb(memMb)}</div>;
  return memMb === null ? null : <span className="bw-chip" title="Memory of all Chrome processes of this browser, counted like Activity Monitor does (footprint). The server reads it at most every 15 s.">{mb(memMb)}</span>;
}

// Sound on or off for this browser (setSound in server/task-browser.ts). A running browser changes at once (a browser
// with the --mute-audio start flag restarts for the sound on); a stopped browser gets the choice at its next start.
// The switch shows the new state at the click, and the server's answer (or an error) sets the state it really has.
// check is the state that the server read back from Chrome (checkSound): with the switch off, 'unverified' shows a
// warning icon instead of the muted icon, and a click mutes the browser again (the server restarts it with
// --mute-audio when the tabs cannot be muted).
function SoundSwitch({ id, muted, check, labeled = false, onChange, onDone, onError }: { id: string; muted: boolean | null; check: SoundCheck; labeled?: boolean; onChange: (muted: boolean) => void; onDone: (s: BrowserStatus) => void; onError: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  if (muted === null) return null;
  const unsure = muted && check.state === 'unverified';
  const toggle = async () => {
    // the click turns the sound on when it is off, and mutes again when the mute is not confirmed
    const on = muted && !unsure;
    onChange(!on); setBusy(true);
    try { onDone(await api.browserSound(id, on)); }
    catch (e) { onChange(muted); onError(String((e as Error).message || e)); } finally { setBusy(false); }
  };
  const title = unsure ? `The sound switch is off, but Taskboard could not confirm that this browser is muted. ${check.reason || ''} Click to mute it again.`
    : muted ? `Sound is off.${check.state === 'muted' ? ' Taskboard checked that the browser is muted.' : ''} Click to turn the sound on.` : 'Sound is on. Click to turn the sound off.';
  const label = unsure ? 'Mute not confirmed' : muted ? 'Sound off' : 'Sound on';
  return (
    <button className={`${labeled ? 'btn' : 'bw-ib'} bw-sound ${muted ? '' : 'on'} ${unsure ? 'unsure' : ''}`} onClick={toggle} disabled={busy} aria-pressed={!muted} aria-label={label} title={title}>
      <Icon d={unsure ? I.unverified : muted ? I.muted : I.sound} />{labeled && <span>{label}</span>}
    </button>
  );
}

// the zoom levels of the view, as in Chrome
const ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const TIP_MS = 600;
// The title of the element under the mouse, like a browser's tooltip: it shows TIP_MS after the mouse stopped there, a
// little below the mouse.
function Tooltip({ tip, at }: { tip: { text: string; at: number }; at: { x: number; y: number } }) {
  const [show, setShow] = useState(false);
  useEffect(() => { setShow(false); const t = setTimeout(() => setShow(true), Math.max(0, TIP_MS - (Date.now() - tip.at))); return () => clearTimeout(t); }, [tip]);
  return show ? <div className="bw-tip" role="tooltip" style={{ left: at.x + 4, top: at.y + 20 }}>{tip.text}</div> : null;
}
