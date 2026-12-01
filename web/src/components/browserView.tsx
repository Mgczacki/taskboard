// The parts that the two views of a task browser share: TaskBrowser.tsx (the desktop view) and PhoneBrowser.tsx (the
// phone layout).
// - useBrowserView: the /ws/browser socket with its messages, the frames on a canvas, the page's dialog, menu and lists.
// - the icons, the tab list, the strip with the agent's action, and the agent's pointer.
// Each view adds its own layout and its own input (mouse and keys, or touch). keepSize: the view never changes the size
// of the page (the phone), so the page stays as the Mac view or the agent has it.
import { useEffect, useRef, useState } from 'react';
import type { BrowserStatus, BrowserTab } from '../api';
import { countMessage } from '../perfStats';

// ---------- icons (24 x 24 paths, drawn with the text colour) ----------
export const I = {
  back: 'M15 6l-6 6 6 6', forward: 'M9 6l6 6-6 6', reload: 'M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6', stop: 'M6 6l12 12M18 6L6 18',
  plus: 'M12 5v14M5 12h14', close: 'M7 7l10 10M17 7L7 17', lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z', info: 'M12 8h.01M11 12h1v5h1M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9M12 3C9.5 5.6 8.2 8.6 8.2 12s1.3 6.4 3.8 9',
  sound: 'M5 9v6h4l5 4V5L9 9H5zM17 9a4 4 0 0 1 0 6M19.5 6.5a8 8 0 0 1 0 11', muted: 'M5 9v6h4l5 4V5L9 9H5zM17 9l5 6M22 9l-5 6', unverified: 'M5 9v6h4l5 4V5L9 9H5zM19 6v8M19 18h.01',
  popout: 'M14 4h6v6M20 4l-8 8M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5', power: 'M12 3v8M7.1 6.3a7 7 0 1 0 9.8 0',
  more: 'M5 12h.5M12 12h.5M19 12h.5', down: 'M6 9l6 6 6-6', canvas: 'M4 5h16v14H4zM4 13h16',
  grow: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5', shrink: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5', copy: 'M9 9h10v11H9zM5 15V4h10',
};
export function Icon({ d, size = 16, weight = 2 }: { d: string; size?: number; weight?: number }) {
  return <svg className="bw-svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
}

// The page icon from Chrome's tab list, or the first letter of the site when the page has none or it fails to load.
export function Favicon({ tab }: { tab: BrowserTab }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [tab.faviconUrl]);
  const host = siteOf(tab.url);
  if (tab.faviconUrl && !bad) return <img className="bw-fav" src={tab.faviconUrl} alt="" referrerPolicy="no-referrer" onError={() => setBad(true)} />;
  return host ? <span className="bw-fav letter">{host[0].toUpperCase()}</span> : <span className="bw-fav"><Icon d={I.globe} size={14} /></span>;
}
export const siteOf = (url: string) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : ''; } catch { return ''; } };

export const tabName = (t: BrowserTab) => t.title && t.title !== t.url ? t.title : siteOf(t.url) || (t.url === 'about:blank' ? 'New tab' : t.url);

// The address as Chrome shows it when the field is not focused: the host in full colour, the rest dimmed.
export function urlParts(url: string): { scheme: string; host: string; rest: string; secure: boolean | null } {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return { scheme: '', host: '', rest: url, secure: null };
    return { scheme: u.protocol === 'http:' ? 'http://' : '', host: u.host, rest: (u.pathname === '/' ? '' : u.pathname) + u.search + u.hash, secure: u.protocol === 'https:' };
  } catch { return { scheme: '', host: '', rest: url, secure: null }; }
}

// The tab list of the compact row: one row for each tab, with a find field from 8 tabs. Up and Down move the
// selection, Enter shows the selected tab, Escape closes the list.
export function TabList({ tabs, active, name, offered, onSelect, onClose, onNew, onDone }: { tabs: BrowserTab[]; active: string; name: (t: BrowserTab) => string; offered: string[]; onSelect: (id: string) => void; onClose: (id: string) => void; onNew: () => void; onDone: () => void }) {
  const [find, setFind] = useState('');
  const [sel, setSel] = useState(-1);
  const box = useRef<HTMLDivElement>(null), field = useRef<HTMLInputElement>(null);
  const q = find.trim().toLowerCase();
  const shown = q ? tabs.filter(t => (t.title + ' ' + t.url).toLowerCase().includes(q)) : tabs;
  const at = sel >= 0 ? Math.min(sel, shown.length - 1) : Math.max(0, shown.findIndex(t => t.id === active));
  useEffect(() => { (field.current || box.current)?.focus(); }, []);
  useEffect(() => { box.current?.querySelector('.bw-li.sel')?.scrollIntoView({ block: 'nearest' }); }, [at]);
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel(Math.min(shown.length - 1, at + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(Math.max(0, at - 1)); }
    else if (e.key === 'Enter' && shown[at]) { e.preventDefault(); onSelect(shown[at].id); }
    else if (e.key === 'Escape') { e.preventDefault(); onDone(); }
  };
  return (
    <div className="bw-pop bw-list" ref={box} tabIndex={-1} onKeyDown={keys} role="listbox" aria-label="Tabs">
      <div className="bw-lh"><b>{tabs.length} {tabs.length === 1 ? 'tab' : 'tabs'}</b><span>↑ ↓ · Enter</span></div>
      {tabs.length >= 8 && <input ref={field} className="bw-lf" value={find} onChange={e => { setFind(e.target.value); setSel(0); }} placeholder="Find a tab" aria-label="Find a tab" spellCheck={false} />}
      <div className="bw-lb">
        {shown.map((t, i) => (
          <div key={t.id} role="option" aria-selected={t.id === active} className={`bw-li ${t.id === active ? 'on' : ''} ${i === at ? 'sel' : ''}`} onClick={() => onSelect(t.id)} onMouseMove={() => { if (i !== at) setSel(i); }} title={t.url}>
            <span className="bw-li-f"><Favicon tab={t} />{t.dialog ? <i className="bw-ask" /> : offered.includes(t.id) && <i className="bw-new" />}</span>
            <span className="t">{name(t)}<small>{siteOf(t.url) || t.url}</small></span>
            {t.dialog && <span className="bw-tag" title={t.dialog.message}>waits for an answer</span>}
            <button className="bw-x" onClick={e => { e.stopPropagation(); onClose(t.id); }} aria-label="Close this tab" title="Close this tab"><Icon d={I.close} size={12} /></button>
          </div>
        ))}
        {!shown.length && <div className="bw-lempty">No tab matches</div>}
      </div>
      <button className="bw-li add" onClick={onNew}><Icon d={I.plus} size={15} /><span className="t">New tab</span></button>
    </div>
  );
}

// ---------- what the agent does ----------
// AgentEvt: one action of the agent (server/task-browser.ts agentWatch), with the label of the element it hit and the
// time this view got it (seen).
export interface AgentEvt { kind: 'click' | 'type' | 'key' | 'scroll' | 'navigate' | 'newTab' | 'upload' | 'look' | 'drag'; target?: string; x?: number; y?: number; url?: string; chars?: number; label?: string; shown?: boolean; seen: number }
export const STRIP_MS = 30000, BOTH_MS = 4000, POINTER_MS = 3000;
export function agentText(e: AgentEvt): string {
  const on = e.label ? ` “${e.label}”` : '';
  const where = e.shown === false ? ' in another tab' : '';
  switch (e.kind) {
    case 'click': return (on ? `Clicked${on}` : 'Clicked the page') + where;
    case 'type': return `Typed ${e.chars || 0} ${e.chars === 1 ? 'character' : 'characters'}${on ? ` into${on}` : ''}${where}`;
    case 'key': return `Pressed ${e.url || 'a key'}${where}`;
    case 'scroll': return 'Scrolled the page' + where;
    case 'navigate': { if (!e.url) return 'Reloaded the page' + where; try { return `Opened ${new URL(e.url).host || e.url}${where}`; } catch { return `Opened ${e.url}${where}`; } }
    case 'newTab': return 'Opened a new tab';
    case 'upload': return `Chose ${e.chars || 0} ${e.chars === 1 ? 'file' : 'files'} for an upload${where}`;
    case 'drag': return 'Dragged on the page' + where;
    default: return 'Looked at the page' + where;
  }
}
export const ago = (ms: number) => ms < 1500 ? 'now' : ms < 60000 ? `${Math.round(ms / 1000)} s ago` : `${Math.round(ms / 60000)} min ago`;
// The strip under the address row: the agent's request for help (orange, with a note field and Done), or else the
// agent's last action for STRIP_MS after it. When the user also acted within BOTH_MS, it says that both use the page.
// It blocks nothing: the user and the agent can act at any time.
export function AgentStrip({ evt, ask, note, setNote, userAt, onDone, onWindow, who = 'Agent' }: { who?: string; evt: AgentEvt | null; ask: { reason: string; at: string } | null; note: string; setNote: (v: string) => void; userAt: React.MutableRefObject<number>; onDone: () => void; onWindow?: () => void }) {
  const [, tick] = useState(0);
  const live = !!evt && Date.now() - evt.seen < STRIP_MS;
  useEffect(() => { if (!live && !ask) return; const t = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(t); }, [live, !!ask, evt?.seen]);
  if (ask) return (
    <div className="bw-agentline asking" role="status">
      <span className="bw-who"><i />The agent asks you</span>
      <span className="bw-what" title={ask.reason}>“{ask.reason}”</span>
      <input className="bw-note" value={note} onChange={e => setNote(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') onDone(); }} placeholder="Note for the agent (optional)" aria-label="Note for the agent" />
      <button className="btn primary" onClick={onDone} title="Tell the agent that you are done. Your note goes with it.">Done</button>
      {onWindow && <button className="btn" onClick={onWindow} title="A normal Chrome window on this computer, with the same profile and tabs. For passkeys, password managers and hard sign-ins. The pages load again.">Open in a window</button>}
    </div>
  );
  if (!live) return null;
  const both = Math.abs(userAt.current - evt!.seen) < BOTH_MS && Date.now() - userAt.current < STRIP_MS;
  return (
    <div className={`bw-agentline ${both ? 'both' : ''}`} role="status">
      <span className="bw-who"><i />{both ? 'You and the agent both use this page' : who}</span>
      <span className="bw-what">{both ? 'Agent: ' : ''}{agentText(evt!)} · {ago(Date.now() - evt!.seen)}</span>
    </div>
  );
}
// The agent's pointer over the page: where it clicked, scrolled or dropped last, for POINTER_MS, with a ring at a click.
// The point is in CSS pixels of the page, like the frame size (frameSize), so it maps to the canvas in percent.
export function AgentPointer({ evt, frame, active }: { evt: AgentEvt; frame: { w: number; h: number }; active: string }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setTimeout(() => tick(n => n + 1), POINTER_MS + 50); return () => clearTimeout(t); }, [evt.seen]);
  if (evt.x === undefined || evt.y === undefined || Date.now() - evt.seen > POINTER_MS || (evt.target && evt.target !== active) || !frame.w || !frame.h) return null;
  const style = { left: `${(evt.x / frame.w) * 100}%`, top: `${(evt.y / frame.h) * 100}%` };
  return (
    <div className="bw-apointer" style={style} aria-hidden="true">
      {evt.kind === 'click' && <span key={evt.seen} className="bw-aring" />}
      <svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 2l16 9-7 2-3 7z" fill="var(--bw-agent)" stroke="#fff" strokeWidth="1.5" /></svg>
      <span className="bw-atag">Agent</span>
    </div>
  );
}

export type SoundCheck = { state: 'muted' | 'on' | 'unverified' | null; reason?: string };

// ---------- the parts of the page that the view draws ----------
export type Widget = { kind: 'select'; rect: { x: number; y: number; w: number; h: number }; selectedIndex: number; options: { text: string; disabled: boolean; group: string }[] }
  | { kind: 'input'; rect: { x: number; y: number; w: number; h: number }; inputType: string; value: string; min?: string; max?: string; step?: string };
export interface PageMenu { x: number; y: number; href: string; src: string; selection: boolean }
export interface DownloadItem { guid: string; name: string; url: string; state: 'inProgress' | 'completed' | 'canceled'; old?: boolean; hidden?: boolean }


// the CSS cursor keywords that the page can report ('cursor' from the server); other values show the arrow
const CURSORS = new Set(['default', 'pointer', 'text', 'vertical-text', 'move', 'grab', 'grabbing', 'crosshair', 'help', 'wait', 'progress', 'not-allowed', 'no-drop', 'copy', 'alias', 'cell', 'context-menu', 'zoom-in', 'zoom-out', 'none', 'all-scroll', 'col-resize', 'row-resize', 'n-resize', 'e-resize', 's-resize', 'w-resize', 'ne-resize', 'nw-resize', 'se-resize', 'sw-resize', 'ew-resize', 'ns-resize', 'nesw-resize', 'nwse-resize']);

// opts are read when the socket connects. onOpen: called when the socket is open. onActive: the view shows another tab.
export function useBrowserView(id: string, opts: { autostart?: boolean; keepSize?: boolean } = {}) {
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [active, setActive] = useState('');
  const [state, setState] = useState<BrowserStatus | null>(null);
  const [running, setRunning] = useState<boolean | null>(null);
  const [agents, setAgents] = useState(0);
  const [followAgent, setFollowAgent] = useState(false);
  const followRef = useRef(false);
  const [muted, setMuted] = useState<boolean | null>(null);
  const [soundCheck, setSoundCheck] = useState<SoundCheck>({ state: null });
  const [nav, setNav] = useState({ loading: false, canBack: false, canForward: false });
  const [err, setErr] = useState('');
  const [flash, setFlash] = useState('');
  const [framed, setFramed] = useState(false);
  const [promptText, setPromptText] = useState('');
  const [cursor, setCursor] = useState('default');
  // offers: new tabs that did not take the view
  const [offers, setOffers] = useState<string[]>([]);
  // What the agent did last ('agent' from the server, AgentEvent in server/task-browser.ts), and its request for help.
  // userAt: the time of the user's last input in this view, so the strip can say that both act on the page.
  const [agentEvt, setAgentEvt] = useState<AgentEvt | null>(null);
  const [ask, setAsk] = useState<{ reason: string; at: string } | null>(null);
  const [askNote, setAskNote] = useState('');
  const userAt = useRef(0);
  // the pixels for each point of the running browser (scale) and the ones that a start would use now (wantScale)
  const [scale, setScale] = useState({ now: 1, want: 1 });
  // Open in a window (server/task-browser.ts setWindow): inWindow while the browser is a normal Chrome window on this
  // computer; switching while a change runs; unsent when the pages have text that a change would lose (the view asks).
  const [inWindow, setInWindow] = useState(false);
  const [switching, setSwitching] = useState<boolean | null>(null);
  const [unsent, setUnsent] = useState<{ on: boolean; fields: number } | null>(null);
  // The parts of the page that headless Chrome does not draw (WIDGETS in server/task-browser.ts): the view draws a
  // select list (widget kind 'select'), opens a picker of its own browser (kind 'input'), shows a context menu (menu),
  // asks for files for the page's file chooser (chooser), and lists downloads.
  const [widget, setWidget] = useState<Widget | null>(null);
  const [menu, setMenu] = useState<PageMenu | null>(null);
  const [chooser, setChooser] = useState<{ multiple: boolean } | null>(null);
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  // tip: the title of the element under the mouse ('title' from the server), shown after TIP_MS like a tooltip
  const [tip, setTip] = useState<{ text: string; x: number; y: number; at: number } | null>(null);
  const [autoSwitch, setAutoSwitch] = useState({ on: true, own: false });
  const canvas = useRef<HTMLCanvasElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  // the size of the page in CSS pixels: frameSize for input (read at once), frame for a view that draws with it
  const frameSize = useRef({ w: 1280, h: 800 });
  const [frame, setFrame] = useState({ w: 1280, h: 800 });
  const ws = useRef<WebSocket | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onActive = useRef<(id: string, auto?: { from: string; reason: string }) => void>(() => {});
  const onOpen = useRef<() => void>(() => {});
  const selection = useRef(''), peekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const peek = () => { clearTimeout(peekTimer.current); peekTimer.current = setTimeout(() => send({ type: 'copy', peek: true }), 120); };

  // Frames: createImageBitmap decodes one JPEG at a time off the main thread. A frame that comes during a decode waits
  // (next), and a newer frame replaces it. The canvas draws the newest decoded frame once in each animation frame.
  // Each frame is reported ('drawn') when its decode ends or when a newer frame replaces it: the server sends at most
  // two frames that the view did not report, so frames never queue up here while the main thread is busy (back
  // pressure in server/task-browser.ts). gen: clearFrames() makes the frames that are still in a decode old.
  const frames = useRef({ shown: false, decoding: false, next: null as Blob | null, bitmap: null as ImageBitmap | null, raf: 0, gen: 0 });
  const drawn = () => send({ type: 'drawn' });
  const decode = (b: Blob) => {
    const f = frames.current, gen = f.gen;
    f.decoding = true;
    const done = (bm: ImageBitmap | null) => {
      f.decoding = false;
      drawn();
      if (bm && gen === f.gen) {
        f.bitmap?.close();
        f.bitmap = bm;
        if (!f.raf) f.raf = requestAnimationFrame(paint);
      } else bm?.close(); // a frame that does not decode: the next one replaces it
      const n = f.next; f.next = null;
      if (n) decode(n);
    };
    createImageBitmap(b).then(done, () => done(null));
  };
  const paint = () => {
    const f = frames.current, c = canvas.current, bm = f.bitmap;
    f.raf = 0; f.bitmap = null;
    if (!bm) return;
    if (c) {
      if (c.width !== bm.width || c.height !== bm.height) { c.width = bm.width; c.height = bm.height; }
      c.getContext('2d')?.drawImage(bm, 0, 0);
    }
    bm.close();
    if (c && !f.shown) { f.shown = true; setFramed(true); setRunning(true); }
  };
  const showFrame = (b: Blob) => {
    const f = frames.current;
    if (!f.decoding) decode(b);
    else { if (f.next) drawn(); f.next = b; }
  };
  const clearFrames = () => {
    const f = frames.current;
    f.shown = false; f.gen++;
    if (f.next) { f.next = null; drawn(); }
    f.bitmap?.close(); f.bitmap = null;
    const c = canvas.current; c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
  };
  useEffect(() => () => { const f = frames.current; cancelAnimationFrame(f.raf); f.bitmap?.close(); }, []);
  const send = (m: object) => { if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(m)); };
  const note = (text: string) => { setFlash(text); clearTimeout(flashTimer.current); flashTimer.current = setTimeout(() => setFlash(''), 1600); };

  useEffect(() => {
    let closed = false, retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const s = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/browser?id=${encodeURIComponent(id)}${opts.autostart ? '&start=1' : ''}${opts.keepSize ? '&size=keep' : ''}`);
      ws.current = s;
      s.binaryType = 'blob';
      s.onmessage = ev => {
        countMessage(ev.data);
        // a binary message is one JPEG frame of the page
        if (ev.data instanceof Blob) { showFrame(ev.data); return; }
        const m = JSON.parse(ev.data);
        if (m.type === 'frameSize') { frameSize.current = { w: m.w, h: m.h }; setFrame(frameSize.current); }
        // the server sends the tabs every second: an unchanged list keeps the old array, so the view does not draw again
        else if (m.type === 'agent') setAgentEvt({ ...m, seen: Date.now() });
        else if (m.type === 'followAgent') { followRef.current = !!m.on; setFollowAgent(!!m.on); }
        else if (m.type === 'ask') setAsk(m.ask || null);
        else if (m.type === 'widget') { setMenu(null); setWidget(m); }
        else if (m.type === 'menu') { setWidget(null); setMenu(m); }
        else if (m.type === 'fileChooser') setChooser({ multiple: !!m.multiple });
        else if (m.type === 'download') setDownloads(prev => [...prev.filter(d => d.guid !== m.guid), m].slice(-20));
        else if (m.type === 'windowUnsent') setUnsent({ on: !!m.on, fields: m.fields || 0 });
        else if (m.type === 'windowSwitching') { setSwitching(!!m.on); setTimeout(() => setSwitching(null), 20000); }
        else if (m.type === 'tabs') { setInWindow(prev => { const w = !!m.window; if (w !== prev) setSwitching(null); return w; }); if (typeof m.scale === 'number') setScale(prev => prev.now === m.scale && prev.want === m.wantScale ? prev : { now: m.scale, want: m.wantScale || 1 }); setAsk(prev => JSON.stringify(prev) === JSON.stringify(m.ask || null) ? prev : m.ask || null); setTabs(prev => JSON.stringify(prev) === JSON.stringify(m.tabs) ? prev : m.tabs); setRunning(true); setAgents(m.agents || 0); setMuted(m.muted ?? null); setSoundCheck(prev => prev.state === (m.soundState ?? null) && prev.reason === m.soundReason ? prev : { state: m.soundState ?? null, reason: m.soundReason }); setErr(''); setAutoSwitch(prev => prev.on === (m.autoSwitch !== false) && prev.own === !!m.autoSwitchOwn ? prev : { on: m.autoSwitch !== false, own: !!m.autoSwitchOwn }); }
        else if (m.type === 'active') { onActive.current(m.id, m.auto); setActive(m.id); setOffers(prev => prev.includes(m.id) ? prev.filter(x => x !== m.id) : prev); }
        else if (m.type === 'offer') setOffers(prev => [...prev.filter(x => x !== m.id), m.id]);
        else if (m.type === 'title') setTip(m.title ? { text: m.title, x: m.x, y: m.y, at: Date.now() } : null);
        else if (m.type === 'cursor') setCursor(CURSORS.has(m.cursor) ? m.cursor : 'default');
        else if (m.type === 'nav') setNav({ loading: !!m.loading, canBack: !!m.canBack, canForward: !!m.canForward });
        else if (m.type === 'copied') {
          const text = typeof m.text === 'string' ? m.text : '';
          // a copy that came before the kept selection was fresh: write the fresh text (the key press still allows it)
          if (!m.peek && text && text !== selection.current) navigator.clipboard?.writeText(text).then(() => note('Copied'), () => {});
          selection.current = text;
        }
        else if (m.type === 'state') { setRunning(m.running); setState(m); setMuted(m.muted ?? null); setSoundCheck({ state: m.soundState ?? null, reason: m.soundReason }); if (!m.running) { setTabs([]); setActive(''); setFramed(false); clearFrames(); } }
        else if (m.type === 'error') setErr(m.message);
      };
      s.onopen = () => { send({ type: 'hello', acks: true, ...(opts.keepSize ? {} : { dpr: devicePixelRatio }), followAgent: followRef.current }); send({ type: 'visible', on: shown.current }); onOpen.current(); };
      s.onclose = () => { if (!closed) retry = setTimeout(connect, 2000); };
    };
    connect();
    // a phone closes the sockets of a page in the background: connect at once when the page shows again
    const again = () => { if (document.visibilityState === 'visible' && ws.current?.readyState === WebSocket.CLOSED) { clearTimeout(retry); connect(); } };
    document.addEventListener('visibilitychange', again);
    return () => { closed = true; clearTimeout(retry); clearTimeout(flashTimer.current); clearTimeout(peekTimer.current); document.removeEventListener('visibilitychange', again); send({ type: 'visible', on: false }); ws.current?.close(); };
  }, [id]);

  // The server streams frames only while the view is on the screen: the page is visible (not a background tab, not a
  // minimized window) and the view intersects the viewport (not display: none, not scrolled out of a Canvas).
  const shown = useRef(true);
  useEffect(() => {
    const el = screen.current; if (!el) return;
    let inView = true;
    const report = () => { const on = inView && document.visibilityState === 'visible'; if (on !== shown.current) { shown.current = on; send({ type: 'visible', on }); } };
    const io = new IntersectionObserver(es => { inView = es[es.length - 1].isIntersecting; report(); });
    io.observe(el);
    document.addEventListener('visibilitychange', report);
    return () => { io.disconnect(); document.removeEventListener('visibilitychange', report); };
  }, [running]);

  const activeTab = tabs.find(t => t.id === active);
  const dialog = activeTab?.dialog;
  useEffect(() => { setPromptText(dialog?.defaultPrompt || ''); }, [active, dialog?.type, dialog?.message]);
  const answer = (accept: boolean) => send({ type: 'dialog', id: active, accept, ...(dialog?.type === 'prompt' ? { text: promptText } : {}) });
  useEffect(() => { setWidget(null); setMenu(null); setChooser(null); }, [active]);
  const back = () => send({ type: 'nav', action: 'back' });
  const forward = () => send({ type: 'nav', action: 'forward' });
  const reload = () => send({ type: 'nav', action: nav.loading ? 'stop' : 'reload' });
  const select = (tab: string) => { if (tab !== active && followRef.current) { followRef.current = false; setFollowAgent(false); } send({ type: 'select', id: tab }); };
  const toggleFollow = () => { const on = !followRef.current; followRef.current = on; setFollowAgent(on); send({ type: 'followAgent', on }); return on; };
  const choose = (value: string | number) => { send({ type: 'widgetSet', value }); setWidget(null); };
  const menuAction = async (what: string) => {
    const m = menu; setMenu(null); if (!m) return;
    if (what === 'open' && m.href) send({ type: 'openLink', url: m.href });
    else if (what === 'openImage' && m.src) send({ type: 'openLink', url: m.src });
    else if (what === 'copyLink' && m.href) navigator.clipboard?.writeText(m.href).then(() => note('Copied the link address'), () => note('Could not copy'));
    else if (what === 'copyImage' && m.src) navigator.clipboard?.writeText(m.src).then(() => note('Copied the image address'), () => note('Could not copy'));
    else if (what === 'copy') { if (selection.current) navigator.clipboard?.writeText(selection.current).then(() => note('Copied'), () => note('Could not copy')); }
    else if (what === 'paste') {
      try { const t = await navigator.clipboard.readText(); if (t) send({ type: 'paste', text: t.slice(0, 300000), html: '', image: '' }); }
      catch { note('Press the paste key: this browser did not allow reading the clipboard'); }
    }
    else if (what === 'back') back(); else if (what === 'forward') forward(); else if (what === 'reload') reload();
  };
  // Done on the agent's request for help, with the user's note
  const askDone = () => { send({ type: 'askDone', note: askNote.trim() }); setAsk(null); setAskNote(''); note('The agent got your answer'); };

  return {
    tabs, active, activeTab, state, setState, running, agents, muted, setMuted, soundCheck, setSoundCheck, nav, err, setErr, flash, note, framed,
    cursor, offers, setOffers, agentEvt, ask, askNote, setAskNote, askDone, userAt, scale, inWindow, switching, unsent, setUnsent, widget, setWidget,
    menu, setMenu, menuAction, chooser, setChooser, downloads, setDownloads, tip, setTip, autoSwitch, followAgent, followRef, toggleFollow, select,
    dialog, promptText, setPromptText, answer, choose, back, forward, reload, send, selection, peek, canvas, screen, frameSize, frame, onActive, onOpen,
  };
}
