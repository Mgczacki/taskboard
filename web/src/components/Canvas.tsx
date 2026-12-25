// Canvas: live terminals for one view at a time. A view is a group (tab), a status-based set, or a hand-picked
// list of tasks (a separate window). Layouts: Columns (full-height terminals in one row that scrolls sideways),
// Grid, Rows. The keys are in keys.ts (⌃⌥ + key by default, so typing into agents is not affected).
import { groupLabel, numOf, refOf, taskRef } from '../address';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Group, SpinOffExchange, Task } from '../api';
import { AGENT_NAME, ATTN, STATUS_LABEL, api, confirmEnd, useStore } from '../api';
import { Dot, GroupName, MachineChip, WhereChip, BrowserAskChip, ErrorMark } from './ui';
import { Terminal, terminalDebugRecord } from './Terminal';
import { PendingMarker } from './PendingCard';
import { hit as key, hitIn, inBrowser, keyLabel, keysText, useKeymap } from '../keys';
import { AskPanel } from './Ask';
import { archiveAll, archiveAndDelete, archivePlan, restoreAll, restoreGroupAndTasks, type ArchiveResult, type ArchiveTarget } from '../groupArchive';
import { dropHint, planCanvasTabDrop, type DropPlan } from '../groupMove';
import { runGroupChange } from '../groupActions';
import { inOrder, moveBy, moveToSlot, slotAt, slotHint } from '../groupOrder';
import { awayText, allMachines, groupFilter, machineOf, mergeOrder, offInView, onMachines, setGroupFilter } from '../groupFilter';
import { orderKey, renderOrder, slotNear, tileHint, withSavedOrder } from '../tileOrder';
import { GroupRuntime } from './GroupRuntime';
import { RuntimeButton, canBrowse, canRun } from './TaskRuntime';
import { panelHolds, type PanelTab } from '../panelShare';
import { BrowserView } from './TaskBrowser';
import { readSplit, writeSplit, type Split } from '../browserSplit';
import { countText, sumCounts } from '../runtimeText';
import { CanvasLinkTitle } from './Links';
import { linkOrder, showLinkedWork } from '../links';
import { GROUP_HINT, HIDE_TITLE, canHide, hiddenHere, hide, unhide, type HiddenByView } from '../hideWindow';
import { fitToolbar, sameFit, type Fit } from '../toolbarFit';
import { StatusToChatButton } from './StatusToChat';
import { PopMenu } from './PopMenu';
import { GroupNeeds, ManagerBadge, ManagerMark, ManagerRoleButton, ManagerScope, WaitLabel, useBoards } from './ManagerBoard';
import { groupManager } from '../managerBoard';
import { loadAccounts, type Account } from './Accounts';
import { CanvasAccountChip, CanvasFailureChip } from './CanvasAccountChip';
import { useScrollPosition } from '../scrollPosition';
import { UrgentBadge } from './UrgentMode';

type Layout = 'columns' | 'grid' | 'rows';
const MINW = 640;
const PER_PAGE = ['off', 2, 3, 4, 6, 8] as const;
const LAYOUT_NAME: Record<Layout, string> = { columns: 'Columns', grid: 'Grid', rows: 'Rows' };
// the layout buttons of a tight toolbar (toolbarFit.ts): a square with vertical lines, with both, with horizontal lines
const LAYOUT_ICON: Record<Layout, string> = { columns: '▥', grid: '▦', rows: '▤' };
const GESTURE_GAP = 150;  // ms without a wheel event that ends one trackpad swipe
const AXIS_LOCK = 8;      // px a swipe moves before it is locked to one axis
const PAGE_SWIPE = 60;    // px a horizontal swipe moves before it changes the page
const GCOLORS = ['#e3b341', '#58a6ff', '#3fb950', '#db61a2', '#a371f7', '#f78166', '#2dd4bf', '#8b949e'];
// the hidden windows of each view (hideWindow.ts) for the life of the page: a reload shows them again
let sessionHidden: HiddenByView = {};
// an eye with a slash: Hide is not Close, so the button does not use ✕
const EyeOff = () => <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true" style={{ verticalAlign: '-2px' }}><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /><path d="M2.5 13.5l11-11" /></svg>;
const UNGROUPED_COLOR = '#6e7681'; // a gray that is not in GCOLORS, so no group has the same colour

// view ids: g:<group id> · ungrouped · needs · live · t:<id,id,...>
// ungrouped is not a group file: it is every task that no group lists, computed here from the groups
const nameOf = (tasks: Task[], id: string) => { const t = tasks.find(x => x.id === id); return t ? taskRef(t) : '#?'; };
export function viewName(view: string, groups: Group[], tasks: Task[]) {
  if (view.startsWith('g:')) { const g = groups.find(g => g.id === view.slice(2)); return g ? groupLabel(g) : 'Group'; }
  if (view === 'ungrouped') return 'Ungrouped';
  if (view === 'needs') return 'Needs you + unread';
  if (view === 'live') return 'All live tasks';
  return view.slice(2).split(',').map(id => nameOf(tasks, id)).join(' ');
}
export function openInWindow(view: string) {
  window.open(`/?solo=1#canvas:${encodeURIComponent(view)}`, 'tb-' + view.slice(0, 60), 'popup,width=1500,height=950');
}

interface Props {
  tasks: Task[]; groups: Group[]; shown: Group[]; off: Set<string>; // shown: the groups with a tab, off: the hidden machines (groupFilter.ts)
  hideGroup: (g: Group) => void; showHidden: () => void; view: string; setView: (v: string) => void; openPanel: (id: string | null, tab?: PanelTab) => void;
  panelTaskId?: string | null; // the task whose panel is open
  panelTab?: PanelTab; // the tab in front in that panel: its tile yields only the part that tab shows (panelShare.ts)
  selected: Set<string>; toggleSel: (id: string) => void; clearSel: () => void; solo: boolean;
  focusMode: boolean; setFocusMode: (f: boolean) => void; toast: (s: string, action?: { label: string; fn: () => void }) => void;
  newTask: () => void; newTaskToFocus: string | null; onNewTaskFocused: () => void;
  onSpinOff: (exchange: SpinOffExchange, task: Task) => void;
}

export function Canvas({ tasks, groups: saved, shown: listed, off: offMachines, hideGroup, showHidden, view, setView, openPanel, panelTaskId, panelTab, selected, toggleSel, clearSel, solo, focusMode, setFocusMode, toast, newTask, newTaskToFocus, onNewTaskFocused, onSpinOff }: Props) {
  // the boards of all groups: the ◆ need you chip of each group tab and the wait text of each window header
  useBoards();
  const [accounts, setAccounts] = useState<Pick<Account, 'id' | 'name'>[]>([]);
  useEffect(() => {
    let active = true;
    const load = () => loadAccounts().then(list => {
      if (!active) return;
      const names = list.map(({ id, name }) => ({ id, name }));
      setAccounts(old => old.length === names.length && old.every((account, i) => account.id === names[i].id && account.name === names[i].name) ? old : names);
    }).catch(() => {});
    void load();
    const timer = setInterval(load, 15000);
    return () => { active = false; clearInterval(timer); };
  }, []);
  const lk = (k: string) => `tb-cv-${view}-${k}`;
  const [layout, setLayout] = useState<Layout>(() => (localStorage.getItem(lk('layout')) as Layout) || 'columns');
  // Links: a task after the open tasks that block it (links.ts). Computed on each change and never saved as the order.
  const [order, setOrder] = useState<'saved' | 'links'>(() => localStorage.getItem(lk('order')) === 'links' ? 'links' : 'saved');
  const [visible, setVisible] = useState<number | 'auto'>(() => { const v = localStorage.getItem(lk('visible')); return v && v !== 'auto' ? Number(v) : 'auto'; });
  const [perPage, setPerPage] = useState<number | 'off'>(() => { const v = localStorage.getItem(lk('perpage')); return v && v !== 'off' ? Number(v) : 'off'; });
  const [page, setPage] = useState(() => Number(localStorage.getItem(lk('page'))) || 0);
  // the browsers and processes of this view's tasks (GroupRuntime), shown above the windows
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  // the toolbar: the items in its More menu (toolbarFit.ts), their measured widths, and the width of the toolbar
  const [toolFit, setToolFit] = useState<Fit>({ overflow: [], tight: false });
  const [moreOpen, setMoreOpen] = useState(false);
  const closeMore = useCallback(() => setMoreOpen(false), []);
  const [toolWidth, setToolWidth] = useState(0);
  const toolRef = useRef<HTMLDivElement>(null), moreBtn = useRef<HTMLButtonElement>(null), addBtn = useRef<HTMLButtonElement>(null);
  const toolWidths = useRef({ full: new Map<string, number>(), tight: new Map<string, number>() });
  useEffect(() => { const el = toolRef.current; if (!el) return; const ro = new ResizeObserver(() => setToolWidth(el.clientWidth)); ro.observe(el); return () => ro.disconnect(); }, []);
  const [focused, setFocused] = useState<string | null>(null);
  const [maxId, setMaxId] = useState<string | null>(null);
  const [font, setFont] = useState<Record<string, number>>({});
  const [menu, setMenu] = useState<null | 'add' | 'new' | { group: string }>(null);
  const [frozen, setFrozen] = useState<string[] | null>(null);     // status-based views do not move windows on their own
  const [extra, setExtra] = useState<string[]>([]);
  // windows hidden with the Hide button, by view (hideWindow.ts); sessionHidden keeps them when the Canvas page closes
  const [hiddenBy, setHiddenBy] = useState<HiddenByView>(() => sessionHidden);
  useEffect(() => { sessionHidden = hiddenBy; }, [hiddenBy]);
  const [dropTab, setDropTab] = useState<{ key: string; refused?: string } | null>(null); // the tab under a dragged window: g:<id> or ungrouped
  const [reveal, setReveal] = useState(false);
  // Dragging a group tab: the dragged group and the slot (gap between two tabs) under the pointer (groupOrder.ts).
  const [tabDrag, setTabDrag] = useState<{ id: string; slot: number | null } | null>(null);
  // The new tab order until the server sends the saved groups back, so the tabs do not jump back for a moment.
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  useEffect(() => setPendingOrder(null), [saved]);
  const groups = useMemo(() => inOrder(saved, pendingOrder), [saved, pendingOrder]);
  // the groups with a tab: the listed ones, and the group in front also when the filter leaves it out
  const tabGroups = useMemo(() => { const on = new Set(listed.map(g => g.id)); return groups.filter(g => on.has(g.id) || view === 'g:' + g.id); }, [groups, listed, view]);
  const draggedTab = useRef(false); // true from the end of a tab drag until its click event, so the drop does not open the tab
  // Dragging a window: the dragged task and the slot (gap between two windows on screen) under the pointer (tileOrder.ts).
  const [tileDrag, setTileDrag] = useState<{ id: string; slot: number | null } | null>(null);
  // The saved order of the views that are not a group (server/canvasOrder.ts).
  const { canvasOrder: savedOrder, runtime: runtimeCounts } = useStore();
  // The new window order of a view until the server sends the saved order back, so the windows do not jump back.
  const [pendingTiles, setPendingTiles] = useState<{ view: string; ids: string[] } | null>(null);
  useEffect(() => setPendingTiles(null), [saved, savedOrder, view]);
  const [ending, setEnding] = useState<string | null>(null); // the window whose header asks "End & archive?"
  const [archiving, setArchiving] = useState<{ group: Group; deleteGroup: boolean } | null>(null);
  const [asking, setAsking] = useState<Set<string>>(new Set()); // tiles with the Ask panel (labeled BTW) open
  // The browser of a task inside its window (browserSplit.ts), saved for each task. Only a click on 🌐 starts a stopped
  // browser: a window that opens with the browser shown from an earlier visit waits for the Start button.
  const [splits, setSplits] = useState<Record<string, Split>>({});
  const startHere = useRef(new Set<string>());
  const splitOf = (id: string) => splits[id] ?? readSplit(id);
  // the parts of a task that its open panel shows: the tile does not show them as well
  const held = (id: string) => panelHolds(id, panelTaskId, panelTab);
  const setSplit = (id: string, s: Split) => { writeSplit(id, s); setSplits(m => ({ ...m, [id]: s })); };
  // the task panel opened the browser here (openBrowserSplit): forget the value read before, read the saved one again
  useEffect(() => {
    const reread = (e: Event) => { const id = (e as CustomEvent<string>).detail; setSplits(m => { const n = { ...m }; delete n[id]; return n; }); };
    window.addEventListener('tb-split', reread); return () => window.removeEventListener('tb-split', reread);
  }, []);
  const toggleBrowser = (id: string) => { const s = splitOf(id); if (s.open) startHere.current.delete(id); else startHere.current.add(id); setSplit(id, { ...s, open: !s.open }); };
  const toggleAsk = (id: string) => setAsking(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const stage = useRef<HTMLDivElement>(null);
  // The stage width decides how many windows fit. It is measured before the first paint, and the windows (and their
  // terminals) mount only then: with a guessed width each terminal attached at the wrong size, and the agent drew its
  // screen twice (one window per screen at 1200 px, then two at the real width).
  const [measuredW, setW] = useState<number | null>(null);
  useScrollPosition(stage, `canvas:${view}:${layout}:${page}`, measuredW !== null);
  const W = measuredW ?? 1200;
  useKeymap();

  useEffect(() => { setOrder(localStorage.getItem(lk('order')) === 'links' ? 'links' : 'saved'); setLayout((localStorage.getItem(lk('layout')) as Layout) || 'columns'); const v = localStorage.getItem(lk('visible')); setVisible(v && v !== 'auto' ? Number(v) : 'auto'); const pp = localStorage.getItem(lk('perpage')); setPerPage(pp && pp !== 'off' ? Number(pp) : 'off'); setPage(Number(localStorage.getItem(lk('page'))) || 0); setFrozen(null); setExtra([]); setMaxId(null); setFocused(null); }, [view]);
  useEffect(() => { localStorage.setItem(lk('order'), order); localStorage.setItem(lk('layout'), layout); localStorage.setItem(lk('visible'), String(visible)); localStorage.setItem(lk('perpage'), String(perPage)); localStorage.setItem(lk('page'), String(page)); }, [order, layout, visible, perPage, page, view]);
  useLayoutEffect(() => { setW(stage.current?.clientWidth || 1200); }, []);
  useEffect(() => { const ro = new ResizeObserver(() => setW(stage.current?.clientWidth || 1200)); if (stage.current) ro.observe(stage.current); return () => ro.disconnect(); }, []);

  // windows are for running agents: archived and suspended tasks are left out (suspended ones: see the Resume button).
  // A task whose agent exited at start (startFailed) keeps its window: its dead pane shows why, and its actions stay.
  const live = (t?: Task) => !!t && t.status !== 'archived' && (t.status !== 'suspended' || !!t.startFailed || !!t.restartFailed);
  const liveSet = useCallback(() => view === 'needs' ? tasks.filter(t => ATTN.includes(t.status) || t.status === 'unread').map(t => t.id) : tasks.filter(t => live(t) && t.status !== 'parked').map(t => t.id), [tasks, view]);
  useEffect(() => { if ((view === 'needs' || view === 'live') && !frozen && tasks.length) setFrozen(liveSet()); }, [view, frozen, tasks.length, liveSet]);
  const group = view.startsWith('g:') ? groups.find(g => g.id === view.slice(2)) : undefined;
  // the machine filter: onTasks has the tasks of the visible machines, offHere the machines that this view leaves out
  const onTasks = useMemo(() => onMachines(tasks, offMachines), [tasks, offMachines]);
  const offHere = useMemo(() => offInView(view, groups, offMachines), [view, groups, offMachines]);
  // a task that only groups of hidden machines list shows in Ungrouped, with the names of those groups
  const groupsOn = useMemo(() => onMachines(groups, offMachines), [groups, offMachines]);
  const ungrouped = useMemo(() => { const inGroup = new Set(groupsOn.flatMap(g => g.tasks)); return onTasks.filter(t => !inGroup.has(t.id)).map(t => t.id); }, [onTasks, groupsOn]);
  // every window of the view, with the hidden ones; ids leaves out the hidden ones
  const placed = useMemo(() => {
    let base: string[] = view.startsWith('g:') ? (group?.tasks || []) : view.startsWith('t:') ? view.slice(2).split(',') : view === 'ungrouped' ? ungrouped : (frozen || []);
    base = [...base, ...extra.filter(x => !base.includes(x))];
    // a group view shows the order of the group's tasks list; the other views have their own saved order
    const key = orderKey(view);
    if (key) base = withSavedOrder(base, savedOrder[key]);
    if (pendingTiles?.view === view) base = withSavedOrder(base, pendingTiles.ids);
    return base.filter(id => live(tasks.find(t => t.id === id)));
  }, [view, group, ungrouped, frozen, extra, tasks, savedOrder, pendingTiles]);
  // without the tasks of hidden machines; a window that the user added here stays
  const inView = useCallback((id: string) => { const t = offHere.size ? tasks.find(x => x.id === id) : undefined; return !t || !offHere.has(machineOf(t)) || extra.includes(id); }, [offHere, tasks, extra]);
  const allIds = useMemo(() => placed.filter(inView), [placed, inView]);
  const awayCount = group ? placed.length - allIds.length : 0;
  const hiddenIds = useMemo(() => hiddenHere(hiddenBy, view, allIds), [hiddenBy, view, allIds]);
  const ids = useMemo(() => allIds.filter(id => !hiddenIds.includes(id)), [allIds, hiddenIds]);
  const suspendedHere = (view.startsWith('g:') ? (group?.tasks || []) : view.startsWith('t:') ? view.slice(2).split(',') : view === 'ungrouped' ? ungrouped : []).filter(inView).map(id => tasks.find(t => t.id === id)).filter((t): t is Task => !!t && t.status === 'suspended');
  const newInSmart = (view === 'needs' || view === 'live') && frozen ? liveSet().filter(x => !frozen.includes(x) && inView(x)).length : 0;

  const savedWins = ids.map(id => tasks.find(t => t.id === id)!).filter(Boolean);
  const wins = order === 'links' ? linkOrder(savedWins, tasks) : savedWins;
  // the tasks whose browsers and processes the view lists: in a group view every task of the group that is not archived
  // (a suspended task can keep a stopped browser), in other views the windows on screen
  const runtimeTasks = group ? group.tasks.filter(inView).map(id => tasks.find(t => t.id === id)).filter((t): t is Task => !!t && t.status !== 'archived') : wins;
  // pages: only the tiles of one page are on screen (and connected); the others wait
  const per = perPage === 'off' ? 0 : perPage;
  const pageCount = per ? Math.max(1, Math.ceil(wins.length / per)) : 1;
  const pg = Math.min(page, pageCount - 1);
  useEffect(() => { if (wins.length && page !== pg) setPage(pg); }, [wins.length, page, pg]); // wait for the tasks before clamping a saved page
  const pageWins = per ? wins.slice(pg * per, (pg + 1) * per) : wins;
  const pageOf = (id: string) => per ? Math.floor(wins.findIndex(t => t.id === id) / per) : 0;
  const needsYou = (t: Task) => ATTN.includes(t.status);
  const needBefore = per ? wins.slice(0, pg * per).filter(needsYou).length : 0;
  const needAfter = per ? wins.slice((pg + 1) * per).filter(needsYou).length : 0;
  const shown = maxId ? wins.filter(t => t.id === maxId) : pageWins;
  const tileCount = shown.length;
  const fit = Math.max(1, Math.floor((W - 8) / (MINW + 8)));
  const vis = per || layout !== 'columns' ? tileCount : visible === 'auto' ? Math.min(tileCount, fit) : Math.min(tileCount, visible);
  const gridCols = Math.max(1, Math.min(tileCount || 1, Math.round(Math.sqrt(tileCount * (W / 900)))));
  const lastRow = tileCount % gridCols || gridCols;
  // Give each tile in the last grid row an equal share of the full width.
  const gridTracks = gridCols * lastRow;
  const style: React.CSSProperties = maxId ? { gridTemplateColumns: '1fr' }
    : layout === 'columns' ? { gridAutoFlow: 'column', gridAutoColumns: `calc((100% - ${(Math.max(1, vis) - 1) * 8}px) / ${Math.max(1, vis)})`, overflowX: 'auto' }
    : layout === 'grid' ? { gridTemplateColumns: `repeat(${gridTracks}, 1fr)` }
    : { gridTemplateRows: `repeat(${tileCount || 1}, minmax(160px, 1fr))`, overflowY: 'auto' };

  const addToView = (id: string) => { if (group) api.updateGroup(group.id, { add: id }); else { setExtra(e => [...e, id]); setHiddenBy(h => unhide(h, view, id)); } };
  // the Hide button and the removeWindow shortcut: no group changes; in a group view the shortcut only shows how to drag
  const hideWindow = (id: string) => { if (canHide(view)) setHiddenBy(h => hide(h, view, id)); else toast(GROUP_HINT); };
  // the tile header's ⚙: copies this task's terminal debug record (Terminal.tsx) for a freeze that needs a diagnosis
  const copyDebugRecord = (t: Task) => {
    const record = terminalDebugRecord(t.id);
    if (!record) { toast(`${taskRef(t)} has no open terminal in this window, so there is no debug record.`); return; }
    navigator.clipboard.writeText(JSON.stringify(record, null, 1)).then(() => toast(`Copied the terminal debug record of ${taskRef(t)}.`), e => toast(`Could not copy: ${e.message || e}`));
  };
  // ends the tmux session and archives the task (as in its panel); the window then leaves the canvas by itself
  const endTask = (t: Task) => {
    setEnding(null);
    api.kill(t.id).then(() => {
      if (panelTaskId === t.id) openPanel(null);
      toast(`${taskRef(t)} ended and archived.`, { label: 'Restore', fn: () => { api.setStatus(t.id, 'idle'); } });
    }, e => toast(`Could not end ${taskRef(t)}: ${e.message || e}`));
  };

  // a tile on another page is mounted only after the page changes, so look for it after the next render
  const focus = (id: string) => {
    setFocused(id);
    if (per && !maxId) setPage(pageOf(id));
    setTimeout(() => {
      const el = stage.current?.querySelector(`[data-win="${id}"]`) as HTMLElement | null;
      el?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
      setTimeout(() => (el?.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null)?.focus(), 30);
    }, 0);
  };
  useEffect(() => { if (newTaskToFocus && wins.some(t => t.id === newTaskToFocus)) { focus(newTaskToFocus); onNewTaskFocused(); } }, [newTaskToFocus, wins]);
  // a task number in a link card: the window when it is in this view, else the task panel
  const goTask = (id: string) => { if (wins.some(t => t.id === id)) focus(id); else openPanel(id); };
  const turnPage = (d: number) => setPage(p => Math.max(0, Math.min(pageCount - 1, p + d)));
  const nextNeedy = () => { const l = wins.filter((t, i) => needsYou(t) && Math.floor(i / per) !== pg); return l.find(t => pageOf(t.id) > pg) || l[0]; };

  // Wheel over the canvas. tmux runs with mouse on, so xterm.js cancels every wheel event over a terminal, horizontal
  // ones included. This listener runs first (capture phase). It locks each swipe to the axis it starts on: a vertical
  // swipe goes on to the terminal, a horizontal one scrolls the canvas (or, with pages, turns one page) and never
  // reaches the terminal. Shift + a vertical mouse wheel counts as horizontal.
  // A wheel over a task browser (data-tb-browser, keys.ts BROWSER_AREA) goes to the page in every direction: a page
  // can scroll sideways, and this listener took sideways swipes and Shift + wheel from it (task 201).
  const gesture = useRef({ last: -1e9, axis: null as null | 'x' | 'y', dx: 0, dy: 0, moved: 0, paged: false });
  const onWheel = useRef<(e: WheelEvent) => void>(() => {});
  onWheel.current = e => {
    if (inBrowser(e)) return;
    const g = gesture.current;
    if (e.timeStamp - g.last > GESTURE_GAP) Object.assign(g, { axis: null, dx: 0, dy: 0, moved: 0, paged: false });
    g.last = e.timeStamp;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? (stage.current?.clientWidth || 800) : 1;
    let dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (e.shiftKey && !dx) { dx = dy; dy = 0; }
    if (!g.axis) {
      g.dx += dx; g.dy += dy;
      if (Math.max(Math.abs(g.dx), Math.abs(g.dy)) >= AXIS_LOCK) { g.axis = Math.abs(g.dx) > Math.abs(g.dy) ? 'x' : 'y'; if (g.axis === 'x') dx = g.dx; }
      else if (Math.abs(dx) <= Math.abs(dy)) return;
      else { e.preventDefault(); e.stopPropagation(); return; }
    }
    if (g.axis === 'y') return;
    e.preventDefault(); e.stopPropagation();
    if (per && !maxId) {
      g.moved += dx;
      if (!g.paged && Math.abs(g.moved) >= PAGE_SWIPE) { g.paged = true; turnPage(Math.sign(g.moved)); }
    } else if (stage.current) stage.current.scrollLeft += dx;
  };
  useEffect(() => {
    const el = stage.current; if (!el) return;
    const on = (e: WheelEvent) => onWheel.current(e);
    el.addEventListener('wheel', on, { capture: true, passive: false });
    return () => el.removeEventListener('wheel', on, { capture: true });
  }, []);

  const tabs = [...tabGroups.map(g => 'g:' + g.id), 'ungrouped', 'needs', 'live'];
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (document.querySelector('.scrim.open')) return;
      if (e.key === 'Escape' && focusMode && !(e.target as HTMLElement)?.closest?.('.xterm') && !inBrowser(e)) { setFocusMode(false); return; }
      if (document.querySelector('.triage.open') && hitIn(e, 'triage')) return; // triage is on top and uses these keys
      const i = wins.findIndex(t => t.id === focused);
      const move = (d: number) => { const n = wins[(Math.max(0, i) + d + wins.length) % wins.length]; if (n) { if (maxId) setMaxId(n.id); focus(n.id); } };
      const turnView = (d: number) => setView(tabs[(Math.max(0, tabs.indexOf(view)) + d + tabs.length) % tabs.length]);
      const nth = [1, 2, 3, 4, 5, 6, 7, 8, 9].find(n => key(e, `window${n}`));
      let hit = true;
      if (key(e, 'maximize')) setMaxId(m => m ? null : focused);
      else if (key(e, 'nextWindow')) move(1);
      else if (key(e, 'prevWindow')) move(-1);
      else if (key(e, 'layout')) setLayout(l => l === 'columns' ? 'grid' : l === 'grid' ? 'rows' : 'columns');
      else if (key(e, 'focusMode')) setFocusMode(!focusMode);
      else if (key(e, 'groupLeft') || key(e, 'groupRight')) { if (group && !group.machine && !solo) reorderTabs(group.id, moveBy(tabGroups.filter(g => !g.machine).map(g => g.id), group.id, key(e, 'groupLeft') ? -1 : 1)); }
      else if (key(e, 'windowEarlier') || key(e, 'windowLater')) { if (focused && !maxId) { const next = moveBy(wins.map(t => t.id), focused, key(e, 'windowEarlier') ? -1 : 1); reorderTiles(focused, next); if (next && per) setPage(Math.floor(next.indexOf(focused) / per)); } }
      else if (key(e, 'newGroup')) setMenu('new');
      else if (key(e, 'canvasNewTask')) newTask();
      else if (key(e, 'nextView')) { if (!solo) turnView(1); }
      else if (key(e, 'prevView')) { if (!solo) turnView(-1); }
      else if (key(e, 'nextPage')) { if (per) turnPage(1); else hit = false; }
      else if (key(e, 'prevPage')) { if (per) turnPage(-1); else hit = false; }
      else if (key(e, 'nextNeedy')) { const w = wins.filter(t => ATTN.includes(t.status)); if (w.length) focus(w[(w.findIndex(t => t.id === focused) + 1) % w.length].id); }
      else if (key(e, 'fontUp') || key(e, 'fontDown')) { const d = key(e, 'fontUp') ? 1 : -1; if (focused) setFont(f => ({ ...f, [focused]: Math.max(10, Math.min(20, (f[focused] || 13) + d)) })); }
      else if (key(e, 'removeWindow')) { if (focused) hideWindow(focused); }
      else if (nth) { const t = (maxId ? wins : pageWins)[nth - 1]; if (t) { if (maxId) setMaxId(t.id); focus(t.id); } }
      else hit = false;
      if (hit) { e.preventDefault(); e.stopPropagation(); }
    };
    addEventListener('keydown', on, true);
    return () => removeEventListener('keydown', on, true);
  });

  // focus mode: the tabs and toolbar come back while the pointer is at the top edge
  useEffect(() => {
    if (!focusMode) { setReveal(false); return; }
    // They go away when the pointer is 30 px below the bottom of the toolbar. The toolbar's height is measured: a fixed
    // limit (110 px before) hid a toolbar of two or more rows while the pointer moved to its lower rows.
    const on = (e: MouseEvent) => {
      if (e.clientY < 6) { setReveal(true); return; }
      if (menu || moreOpen) return;
      const bottom = toolRef.current?.getBoundingClientRect().bottom || 0;
      if (e.clientY > Math.max(bottom, 40) + 30) setReveal(false);
    };
    addEventListener('mousemove', on); return () => removeEventListener('mousemove', on);
  }, [focusMode, menu, moreOpen]);

  // Drag a window by its header (the ⠿ handle shows where) to move it. Two kinds of drop:
  // - between two windows: the window moves to that position in this view. Its groups do not change.
  // - on a tab: a group tab moves the task from the current group, or adds it from another view. The Ungrouped tab
  //   takes the task out of the group of the current tab, or out of every group when the current tab is not a group.
  //   A tab that refuses the drop shows why (groupMove.ts).
  // A bar shows the drop position between the windows. Esc cancels the drag.
  const startDrag = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    if (e.metaKey || e.shiftKey) { toggleSel(id); return; }
    const at = tasks.find(t => t.id === id), num = at ? numOf(at) : '?';
    const fromGroup = group?.id;
    const order = wins.map(t => t.id);
    const first = per && !maxId ? pg * per : 0; // the place in `order` of the first window on screen
    const onScreen = shown.map(t => t.id);
    const sx = e.clientX, sy = e.clientY; let moving = false, key: string | null = null, plan: DropPlan | null = null, next: string[] | null = null, x = sx, y = sy;
    const ghost = document.createElement('div');
    const idle = `${refOf(num)} → drop between two windows, on a group tab or on Ungrouped`;
    const show = () => {
      const tab = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest('[data-drop]') as HTMLElement | null;
      key = tab ? tab.dataset.drop! : null;
      plan = planCanvasTabDrop(id, num, key === 'ungrouped' ? groupsOn : groups, key, fromGroup);
      // over the stage (and not over a tab), the slot between the windows on screen; a maximized window has no slot
      const box = stage.current?.getBoundingClientRect();
      const inStage = !tab && !maxId && !!box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
      const rects = onScreen.map(w => stage.current?.querySelector(`[data-win="${w}"]`)?.getBoundingClientRect()).filter((r): r is DOMRect => !!r);
      let slot = inStage && rects.length === onScreen.length ? slotNear(rects, x, y, layout === 'rows') : null;
      next = slot === null ? null : moveToSlot(order, id, first + slot);
      if (!next) slot = null;
      setTileDrag({ id, slot });
      const refused = plan && 'refused' in plan ? plan.refused : undefined;
      ghost.textContent = inStage ? tileHint(next, id, num) : !plan ? idle : 'change' in plan ? `${refOf(num)} → ${dropHint(plan.change)}` : `⊘ ${refused}`;
      ghost.classList.toggle('refused', !inStage && !!refused);
      setDropTab(key ? { key, refused } : null);
    };
    const mv = (ev: PointerEvent) => {
      if (!moving && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
      if (!moving) { moving = true; ghost.className = 'drag-ghost'; document.body.appendChild(ghost); }
      x = ev.clientX; y = ev.clientY;
      ghost.style.left = x + 12 + 'px'; ghost.style.top = y + 12 + 'px';
      // near the left or right edge of a stage that scrolls sideways, scroll it so the windows out of view can be reached
      const el = stage.current, box = el?.getBoundingClientRect();
      if (el && box && y >= box.top && y <= box.bottom) { if (x < box.left + 40) el.scrollLeft -= 24; else if (x > box.right - 40) el.scrollLeft += 24; }
      show();
    };
    const end = () => {
      removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('keydown', esc, true);
      ghost.remove(); setDropTab(null); setTileDrag(null);
    };
    const up = (ev: PointerEvent) => {
      end();
      if (!moving) return;
      x = ev.clientX; y = ev.clientY; show(); setDropTab(null); setTileDrag(null);
      if (next) reorderTiles(id, next);
      else if (!key) return;
      else if (plan && 'change' in plan) runGroupChange(plan.change, toast); else if (plan) toast(plan.refused + '.');
    };
    const esc = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(); } };
    addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('keydown', esc, true);
  };

  // Saves a new window order for this view. Undo puts back the order from before the change.
  const reorderTiles = (moved: string, next: string[] | null) => {
    if (order === 'links') setOrder('saved'); // a move by hand goes back to the saved order
    if (!next) return;
    const before = wins.map(t => t.id);
    const at_ = tasks.find(t => t.id === moved), num = at_ ? numOf(at_) : '?';
    const at = view, inGroup = group?.id, k = orderKey(view);
    const save = (list: string[]) => inGroup ? api.reorderGroupTasks(inGroup, list) : api.setCanvasOrder(k!, mergeOrder(placed, list)); // the windows out of view keep their places
    setPendingTiles({ view: at, ids: next });
    save(next).then(
      () => toast(`Moved ${refOf(num)} to position ${next.indexOf(moved) + 1} of ${next.length}.`, { label: 'Undo', fn: () => { setPendingTiles({ view: at, ids: before }); save(before).catch(e => { setPendingTiles(null); toast(`Could not undo the move: ${e instanceof Error ? e.message : String(e)}`); }); } }),
      e => { setPendingTiles(null); toast(`Could not save the window order: ${e instanceof Error ? e.message : String(e)}`); });
  };
  // the bar for the drop slot: before the window at the slot, or after the last window for the slot at the end
  const tileSlotClass = (i: number) => tileDrag?.slot === i ? 'slot-before' : tileDrag?.slot === shown.length && i === shown.length - 1 ? 'slot-after' : '';

  // Saves a new order of the tabs on screen; the groups without a tab keep their places. Undo puts back the order from before the change.
  const reorderTabs = (moved: string, next: string[] | null) => {
    if (!next) return;
    const before = groups.filter(g => !g.machine).map(g => g.id);
    const movedGroup = groups.find(g => g.id === moved), name = movedGroup ? groupLabel(movedGroup) : 'the group';
    const all = mergeOrder(before, next);
    setPendingOrder(all);
    api.reorderGroups(all).then(
      () => toast(`Moved ${name} to position ${next.indexOf(moved) + 1} of ${next.length}.`, { label: 'Undo', fn: () => { setPendingOrder(before); api.reorderGroups(before).catch(e => { setPendingOrder(null); toast(`Could not undo the move: ${e instanceof Error ? e.message : String(e)}`); }); } }),
      e => { setPendingOrder(null); toast(`Could not save the tab order: ${e instanceof Error ? e.message : String(e)}`); });
  };

  // Drag a group tab sideways to put it in a new position. A bar shows the slot where it goes. Esc cancels the drag.
  const startTabDrag = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button,input')) return;
    const g = groups.find(x => x.id === id); if (!g) return;
    const ids = tabGroups.filter(x => !x.machine).map(x => x.id); // the groups of other machines stay after these
    const sx = e.clientX, sy = e.clientY; let moving = false, slot: number | null = null;
    const ghost = document.createElement('div');
    const rects = () => [...document.querySelectorAll<HTMLElement>('.gtabs [data-group-tab]')].map(el => el.getBoundingClientRect());
    const mv = (ev: PointerEvent) => {
      if (!moving && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
      if (!moving) { moving = true; ghost.className = 'drag-ghost'; document.body.appendChild(ghost); }
      const r = rects();
      // over the tab row (with some room above and below it), the slot under the pointer; elsewhere no slot
      const row = r.length ? { top: Math.min(...r.map(x => x.top)) - 24, bottom: Math.max(...r.map(x => x.bottom)) + 24 } : null;
      slot = row && ev.clientY >= row.top && ev.clientY <= row.bottom ? slotAt(r, ev.clientX) : null;
      if (slot !== null && !moveToSlot(ids, id, slot)) slot = null;
      ghost.textContent = slotHint(ids, id, groupLabel(g), slot);
      ghost.style.left = ev.clientX + 12 + 'px'; ghost.style.top = ev.clientY + 12 + 'px';
      setTabDrag({ id, slot });
    };
    const end = () => {
      removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('keydown', esc, true);
      ghost.remove(); setTabDrag(null);
    };
    const up = () => {
      end();
      if (!moving) return;
      draggedTab.current = true; setTimeout(() => { draggedTab.current = false; }, 0);
      if (slot !== null) reorderTabs(id, moveToSlot(ids, id, slot));
    };
    const esc = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(); if (moving) { draggedTab.current = true; setTimeout(() => { draggedTab.current = false; }, 0); } } };
    addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('keydown', esc, true);
  };
  // the bar for the drop slot: before the tab at the slot, or after the last tab for the slot at the end
  const slotClass = (i: number) => tabDrag?.slot === i ? 'slot-before' : tabDrag?.slot === tabGroups.length && i === tabGroups.length - 1 ? 'slot-after' : '';

  // the window handlers for CanvasWin: one object that keeps its identity, so a window draws again only when its own
  // values change (each change of any task drew every window, its terminal and its buttons before)
  const act = useRef<WinActions>(null!);
  act.current = { startDrag, focus: id => setFocused(id), toggleMax: id => setMaxId(m => m ? null : id), toggleBrowser, setSplit, toggleAsk, openPanel, copyDebugRecord, endTask, setEnding, goTask, onSpinOff, toast, startsHere: id => startHere.current.has(id), hideWindow };
  const dropClass = (k: string) => dropTab?.key === k ? (dropTab.refused ? 'nodrop' : 'drop') : '';
  const dropTitle = (k: string) => dropTab?.key === k && dropTab.refused ? `Cannot drop here: ${dropTab.refused}.` : undefined;
  const off = tasks.filter(t => !ids.includes(t.id) && live(t));
  const focusedTask = tasks.find(t => t.id === focused);
  const waiting = (list: string[]) => list.filter(id => ATTN.includes(tasks.find(t => t.id === id)?.status as Task['status'])).length;

  // The toolbar items in a fixed order. keep: how long an item stays in the toolbar when the width is short
  // (toolbarFit.ts). 0: it never moves to the More menu. end: the item comes after the window count text, at the right.
  // menu: the item in the More menu when it differs from the item in the toolbar.
  const tight = toolFit.tight;
  const runtimeText = countText(sumCounts(runtimeCounts, runtimeTasks.map(t => t.id)));
  const toolbar: { k: string; name: string; keep: number; end?: boolean; node: React.ReactNode; menu?: React.ReactNode }[] = [];
  if (solo) toolbar.push({ k: 'name', name: 'View name', keep: 0, node: <span className="solo-name">{viewName(view, groups, tasks)}</span> });
  toolbar.push({ k: 'new', name: 'New task', keep: 0, node: <button className="btn primary" onClick={newTask} title={`New task (${keysText('canvasNewTask')})`}>{tight ? '＋ New' : '＋ New task'} {!tight && keyLabel('canvasNewTask') && <kbd>{keyLabel('canvasNewTask')}</kbd>}</button> });
  if (!solo) toolbar.push({ k: 'window', name: 'New window', keep: 1, node: <button className="btn" onClick={() => openInWindow(view)} title="Open this view in its own browser window">↗ New window</button> });
  toolbar.push({ k: 'add', name: 'Add window', keep: 7, node: <button ref={addBtn} className="btn" aria-haspopup="true" aria-expanded={menu === 'add'} onClick={() => { setMoreOpen(false); setMenu(m => m === 'add' ? null : 'add'); }}>＋ Add window</button> });
  toolbar.push({ k: 'layout', name: 'Layout', keep: 0, node: <div className="seg" role="group" aria-label="Layout">{(['columns', 'grid', 'rows'] as Layout[]).map(l => <button key={l} className={layout === l ? 'on' : ''} aria-pressed={layout === l} onClick={() => setLayout(l)} title={LAYOUT_NAME[l]} aria-label={LAYOUT_NAME[l]}>{tight ? LAYOUT_ICON[l] : LAYOUT_NAME[l]}</button>)}</div> });
  if (wins.some(t => t.link)) toolbar.push({ k: 'order', name: 'Order', keep: 2, node: <><span className="lbl">Order</span><div className="seg"><button className={order === 'saved' ? 'on' : ''} aria-pressed={order === 'saved'} onClick={() => setOrder('saved')} title="The order you set by moving windows">Saved</button><button className={order === 'links' ? 'on' : ''} aria-pressed={order === 'links'} onClick={() => setOrder('links')} title="Each task after the tasks that block it, and a replaced task after the task that replaces it. A move by hand goes back to Saved.">Links</button></div></> });
  if (layout === 'columns' && !per) toolbar.push({ k: 'visible', name: 'Visible', keep: 3, node: <><span className="lbl">Visible</span><div className="seg">{(['auto', 2, 3, 4, 5] as const).map(v => <button key={v} className={visible === v ? 'on' : ''} aria-pressed={visible === v} onClick={() => setVisible(v)}>{v === 'auto' ? 'Auto' : v}</button>)}</div></> });
  toolbar.push({ k: 'perpage', name: 'Per page', keep: 6, node: <><span className="lbl">Per page</span><div className="seg">{PER_PAGE.map(v => <button key={v} className={perPage === v ? 'on' : ''} aria-pressed={perPage === v} onClick={() => { setPerPage(v); setPage(0); }} title={v === 'off' ? 'Show every window' : `Show ${v} windows at a time`}>{v === 'off' ? 'Off' : v}</button>)}</div></> });
  if (per > 0 && pageCount > 1) {
    const pageText = `Page ${pg + 1} of ${pageCount}, windows ${pg * per + 1}–${Math.min(wins.length, (pg + 1) * per)} of ${wins.length}`;
    toolbar.push({ k: 'pager', name: 'Pages', keep: 0, node: <div className="pager">
      <button className="btn" disabled={pg === 0} onClick={() => turnPage(-1)} title={`Previous page (${keysText('prevPage')})`} aria-label="Previous page">‹{(!tight || needBefore > 0) && <span className="pw" style={needBefore > 0 ? undefined : { visibility: 'hidden' }}>● {needBefore}</span>}</button>
      <span className="lbl" title={pageText}>{tight ? `${pg + 1}/${pageCount}` : <>Page {pg + 1}/{pageCount} · windows {pg * per + 1}–{Math.min(wins.length, (pg + 1) * per)} of {wins.length}</>}</span>
      <button className="btn" disabled={pg === pageCount - 1} onClick={() => turnPage(1)} title={`Next page (${keysText('nextPage')})`} aria-label="Next page">{(!tight || needAfter > 0) && <span className="pw" style={needAfter > 0 ? undefined : { visibility: 'hidden' }}>● {needAfter}</span>}›</button>
    </div> });
    // hidden, not removed, when nothing waits, so its width does not change the toolbar; in the More menu only when something waits
    const needBtn = <button className="btn pneed" style={needBefore + needAfter > 0 ? undefined : { visibility: 'hidden' }} onClick={() => { const t = nextNeedy(); if (t) focus(t.id); }} title={`Go to the next window on another page that needs you (${keysText('nextNeedy')})`}>● {needBefore + needAfter} need you on other pages</button>;
    toolbar.push({ k: 'need', name: 'Need you on other pages', keep: 8, node: needBtn, menu: needBefore + needAfter > 0 ? needBtn : <span className="lbl">Nothing on other pages needs you.</span> });
  }
  if (newInSmart > 0) toolbar.push({ k: 'fresh', name: 'New windows', keep: 8, node: <button className="btn" onClick={() => { setFrozen(liveSet()); }} title="Windows never appear on their own while you work">{newInSmart} new · refresh</button> });
  if (awayCount > 0) toolbar.push({ k: 'away', name: 'Hidden machines', keep: 5, node: <button className="btn" onClick={() => setGroupFilter(allMachines(groupFilter()))} title="The machine filter hides these tasks of the group. Click to show all machines.">{awayText(awayCount)}</button> });
  if (hiddenIds.length > 0) toolbar.push({ k: 'hidden', name: 'Show hidden', keep: 5, node: <button className="btn" onClick={() => setHiddenBy(h => unhide(h, view))} title="Show the windows that you hid in this view">Show hidden ({hiddenIds.length})</button> });
  if (suspendedHere.length > 0) toolbar.push({ k: 'resume', name: 'Resume', keep: 5, end: true, node: <button className="btn" title={`Not running: ${suspendedHere.map(t => taskRef(t) + ' ' + t.title).join(', ')}. Resume starts their agents again and continues their conversations.`} onClick={() => suspendedHere.forEach(t => api.resume(t.id).catch(() => {}))}>{suspendedHere.length} suspended · Resume</button> });
  toolbar.push({ k: 'status', name: 'Status to chat', keep: 9, end: true, node: <StatusToChatButton send={api.statusToChat} toast={toast} tight={tight} /> });
  toolbar.push({ k: 'runtime', name: 'Browsers & processes', keep: 4, end: true, node: <button className={`btn ${runtimeOpen ? 'on' : ''}`} onClick={() => setRuntimeOpen(o => !o)} title={`The browsers and processes of the tasks in this view, with their memory. Each task owns its own.${runtimeText ? ` Running now: ${runtimeText}.` : ''}`}>Browsers & processes{runtimeText && <span className="rtb-total">{runtimeText}</span>}</button> });
  toolbar.push({ k: 'focus', name: 'Focus mode', keep: 2, end: true, node: <button className="btn" onClick={() => setFocusMode(!focusMode)} title={`Focus mode (${keysText('focusMode')})`}>Focus mode {keyLabel('focusMode') && <kbd>{keyLabel('focusMode')}</kbd>}</button> });
  const inMore = (k: string) => toolFit.overflow.includes(k);
  // the group tab row: which ends have tabs scrolled out of sight
  const tabsRef = useRef<HTMLDivElement>(null);
  const [tabEnds, setTabEnds] = useState({ left: false, right: false });
  const tabEdges = useCallback(() => {
    const el = tabsRef.current; if (!el) return;
    const left = el.scrollLeft > 2, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setTabEnds(e => e.left === left && e.right === right ? e : { left, right });
  }, []);
  const scrollTabs = (d: number) => tabsRef.current?.scrollBy({ left: d * Math.max(120, tabsRef.current.clientWidth * 0.7), behavior: 'smooth' });
  useEffect(() => { const el = tabsRef.current; if (!el) return; const ro = new ResizeObserver(tabEdges); ro.observe(el); return () => ro.disconnect(); }, [tabEdges, solo]);
  // the tab of the view in front comes into sight, and the arrows follow a change of the tabs
  useLayoutEffect(() => { tabsRef.current?.querySelector('.gtab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); tabEdges(); }, [view, tabGroups.length, tabEdges]);
  // Measure the items in the toolbar before the paint and move items to the More menu, or back, when the width changes
  // (the ResizeObserver above) or when an item comes, goes or changes its text. The widths of the items in the menu are
  // the widths they had in the toolbar. Items that never move are measured with their full texts while the toolbar is
  // not tight, and the toolbar uses those widths to decide when it is no longer tight.
  const toolSig = [toolbar.map(x => x.k).join(), toolWidth, wins.length, hiddenIds.length, awayCount, newInSmart, suspendedHere.length, pg, pageCount, needBefore, needAfter, runtimeText, solo && viewName(view, groups, tasks)].join('|');
  useLayoutEffect(() => {
    const el = toolRef.current; if (!el) return;
    const seen = toolFit.tight ? toolWidths.current.tight : toolWidths.current.full;
    for (const c of el.querySelectorAll<HTMLElement>(':scope > [data-k]')) seen.set(c.dataset.k!, c.getBoundingClientRect().width);
    const cs = getComputedStyle(el);
    const avail = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    // the width of "More ▾" also while the toolbar is tight and shows "⋯": with two widths the decision went back and forth
    if (moreBtn.current && !toolFit.tight) toolWidths.current.full.set('more', moreBtn.current.getBoundingClientRect().width);
    const moreW = toolWidths.current.full.get('more') || 72;
    const items = toolbar.map(x => ({ k: x.k, keep: x.keep, w: toolWidths.current.full.get(x.k) ?? toolWidths.current.tight.get(x.k) ?? 0 }));
    const next = fitToolbar(items, avail, parseFloat(cs.columnGap) || 8, moreW);
    if (!sameFit(next, toolFit)) setToolFit(next);
    if (!next.overflow.length && moreOpen) setMoreOpen(false);
  }, [toolSig, toolFit]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={`canvas ${focusMode ? 'focus-mode' : ''} ${reveal ? 'reveal' : ''}`}>
      {!solo && <div className="gtabs-wrap"><div className="gtabs" ref={tabsRef} onScroll={tabEdges}>
        {tabGroups.map((g, i) => { const gOff = offInView('g:' + g.id, groups, offMachines); const l = g.tasks.filter(id => { const t = tasks.find(x => x.id === id); return live(t) && !gOff.has(machineOf(t!)); }); const w = waiting(l); return (
          <div key={g.id} data-drop={'g:' + g.id} data-group-tab={g.id} className={`gtab ${view === 'g:' + g.id ? 'on' : ''} ${dropClass('g:' + g.id)} ${tabDrag?.id === g.id ? 'dragging' : ''} ${slotClass(i)}`} style={{ '--gc': g.color } as React.CSSProperties}
            onPointerDown={e => { if (!g.machine) startTabDrag(e, g.id); }}
            onClick={e => { if (!draggedTab.current && !(e.target as HTMLElement).closest('button,input')) setView('g:' + g.id); }} onDoubleClick={() => setMenu({ group: g.id })} title={dropTitle('g:' + g.id) ?? `Drag sideways to move this tab. Drop a window here to move it from the current group, or add it from another view. Double-click for options. Next / previous tab: ${keysText('nextView')} / ${keysText('prevView')}. Move this tab left / right: ${keysText('groupLeft')} / ${keysText('groupRight')}`}>
            <span className="gdot" /><span className="gname" title={groupLabel(g)}><GroupName g={g} /></span><span className="gn">{l.length}</span>{w > 0 && !groupManager(g) && <span className="gw">● {w}</span>}<ManagerMark manager={groupManager(g)} tasks={tasks} open={id => openPanel(id)} /><GroupNeeds group={g.id} open={id => openPanel(id)} toast={toast} />
            <span className="gact"><button title="Open in its own window" onClick={() => openInWindow('g:' + g.id)}>↗</button><button title="Rename, colour, delete" onClick={() => setMenu({ group: g.id })}>⋯</button></span>
          </div>); })}
        {(() => { const l = ungrouped.filter(id => live(tasks.find(t => t.id === id))); const w = waiting(l); return (
          <div data-drop="ungrouped" className={`gtab ${view === 'ungrouped' ? 'on' : ''} ${dropClass('ungrouped')}`} style={{ '--gc': UNGROUPED_COLOR } as React.CSSProperties}
            onClick={e => { if (!(e.target as HTMLElement).closest('button')) setView('ungrouped'); }} title={dropTitle('ungrouped') ?? 'Every task that is not in a group. Drop a window here to take it out of the current group (out of every group from Live or Needs you).'}>
            <span className="gdot" /><span className="gname">Ungrouped</span><span className="gn">{l.length}</span>{w > 0 && <span className="gw">● {w}</span>}
            <span className="gact"><button title="Open in its own window" onClick={() => openInWindow('ungrouped')}>↗</button></span>
          </div>); })()}
        <span className="gsep" />
        {(['needs', 'live'] as const).map(v => { const l = v === 'needs' ? onTasks.filter(t => ATTN.includes(t.status) || t.status === 'unread') : onTasks.filter(t => live(t) && t.status !== 'parked'); return (
          <div key={v} className={`gtab smart ${view === v ? 'on' : ''}`} onClick={() => setView(v)} title={v === 'needs' ? `Shortcut: ${keysText('needsView')}` : undefined}><span className="gdot" /><span className="gname">{viewName(v, groups, tasks)}</span><span className="gn">{l.length}</span></div>); })}
        {view.startsWith('t:') && <div className="gtab on smart"><span className="gdot" /><span className="gname">{viewName(view, groups, tasks)}</span></div>}
        {tabGroups.length < groups.length && <div className="gtab" onClick={showHidden} title="Groups without a tab because of the machine choice, or because you hid them. Click to change this in the sidebar.">{groups.length - tabGroups.length} {groups.length - tabGroups.length === 1 ? 'group' : 'groups'} not shown</div>}
        <div className="gtab newg" onClick={() => setMenu('new')} title={`New group (${keysText('newGroup')})`}>＋ New group</div>
      </div>
        {/* the tab row scrolls sideways; an arrow with a fade shows at each end that has more tabs past it */}
        {tabEnds.left && <button className="gscroll l" onClick={() => scrollTabs(-1)} aria-label="Show the tabs to the left" title="More tabs to the left">‹</button>}
        {tabEnds.right && <button className="gscroll r" onClick={() => scrollTabs(1)} aria-label="Show the tabs to the right" title="More tabs to the right">›</button>}
      </div>}
      <div className={`ctool ${toolFit.tight ? 'tight' : ''}`} ref={toolRef} data-overflow={toolFit.overflow.join(',')}>
        {toolbar.filter(x => !x.end && !inMore(x.k)).map(x => <div key={x.k} className="ct-i" data-k={x.k}>{x.node}</div>)}
        {/* also the spacer: its width starts at 0, so the text that a click on a window adds never wraps the toolbar */}
        <span className="lbl ctool-count">{per && pageCount > 1 ? '' : `${wins.length} windows`}{focusedTask ? `${per && pageCount > 1 ? '' : ' · '}typing into ${taskRef(focusedTask)}` : ''}</span>
        {toolbar.filter(x => x.end && !inMore(x.k)).map(x => <div key={x.k} className="ct-i" data-k={x.k}>{x.node}</div>)}
        {toolFit.overflow.length > 0 && <div className="ct-more">
          <button ref={moreBtn} className={`btn ${moreOpen ? 'on' : ''}`} aria-haspopup="true" aria-expanded={moreOpen} onClick={() => { setMenu(null); setMoreOpen(o => !o); }} title={`More toolbar buttons: ${toolbar.filter(x => inMore(x.k)).map(x => x.name).join(', ')}`}>{toolFit.tight ? '⋯' : 'More ▾'}</button>
          {moreOpen && <PopMenu anchor={moreBtn.current} close={closeMore} className="more-pop" label="More toolbar buttons">
            {/* a click on an action closes the menu; a click on a set of choices (Order, Visible, Per page) keeps it open */}
            <div onClick={e => { if (!(e.target as HTMLElement).closest('.seg')) closeMore(); }}>
              {toolbar.filter(x => inMore(x.k)).map(x => <div key={x.k} className="more-row" data-k={x.k}>{x.menu ?? x.node}</div>)}
            </div>
          </PopMenu>}
        </div>}
        {menu === 'add' && <PopMenu anchor={inMore('add') ? moreBtn.current : addBtn.current} close={() => setMenu(null)} className="add-pop" label={group ? `Add to “${groupLabel(group)}”` : 'Show here'}>
          <div className="mh">{group ? `Add to “${groupLabel(group)}”` : 'Show here'}</div>{off.length ? off.map(t => <button className="mi" key={t.id} onClick={() => { addToView(t.id); setMenu(null); setTimeout(() => focus(t.id), 80); }}><Dot s={t.status} />{taskRef(t)} {t.title}</button>) : <div className="mi">Every live task is already here.</div>}
        </PopMenu>}
      </div>
      {menu === 'new' && <NewGroupMenu tasks={tasks} onScreen={ids} selected={[...selected].filter(id => tasks.some(t => t.id === id))} close={() => setMenu(null)} done={g => { clearSel(); setMenu(null); setView('g:' + g.id); toast(`Group “${g.name}” created`); }} />}
      {menu && typeof menu === 'object' && <GroupMenu onMoved={g => { setMenu(null); setView('g:' + g.id); toast(`Group “${g.name}” is on ${g.machine?.name || 'this machine'} now`); }} tasks={tasks} onHide={g => { setMenu(null); hideGroup(g); }} g={groups.find(x => x.id === menu.group)!} archiveCount={(g => g ? archivePlan(g, groups, tasks).targets.length : 0)(groups.find(x => x.id === menu.group))} onArchiveAll={(g, deleteGroup) => { setMenu(null); setArchiving({ group: { ...g, tasks: [...g.tasks] }, deleteGroup }); }} close={() => setMenu(null)} onDeleted={g => { if (view === 'g:' + g.id) setView('live'); toast(`Deleted “${g.name}”. Its tasks keep running.`, { label: 'Undo', fn: () => { api.restoreGroup(g); setView('g:' + g.id); } }); }} />}
      {archiving && <ArchiveAllPanel g={archiving.group} deleteGroup={archiving.deleteGroup} groups={groups} tasks={tasks} close={() => setArchiving(null)} onDeleted={() => { if (view === 'g:' + archiving.group.id) setView('live'); }} onRestored={() => setView('g:' + archiving.group.id)} onEnded={ids => { if (panelTaskId && ids.includes(panelTaskId)) openPanel(null); }} toast={toast} />}
      {runtimeOpen && <GroupRuntime tasks={runtimeTasks} group={group} onOpen={(id, tab) => openPanel(id, tab)} />}
      <div className="stage-grid" ref={stage} style={style}>
        {!wins.length && <div className="emptyview"><h2>{group ? `“${groupLabel(group)}” is empty` : view === 'ungrouped' && !hiddenIds.length ? 'Every live task is in a group' : 'No windows'}</h2><p>Use <b>＋ New task</b> to start an agent here. Use <b>＋ Add window</b> to show a task that already exists.</p></div>}
        {/* renderOrder: the page keeps the windows in one fixed order and CSS order puts them in place, so a move does not remount a terminal */}
        {measuredW !== null && renderOrder(shown).map(({ item: t, at: i }) => {
          const sp = splitOf(t.id), h = held(t.id);
          return <CanvasWin key={t.id} t={t} accounts={accounts} i={i} act={act} linkTasks={t.link ? tasks : NO_TASKS}
            cls={`win ${t.status} ${t.link?.state === 'superseded' ? 'superseded' : ''} ${focused === t.id ? 'focus' : ''} ${selected.has(t.id) ? 'selected' : ''} ${tileDrag?.id === t.id ? 'dragging' : ''} ${tileSlotClass(i)} ${layout === 'rows' ? 'vslot' : ''}`}
            span={layout === 'grid' && !maxId ? (i < tileCount - lastRow ? lastRow : gridCols) : 0}
            ending={ending === t.id} asking={asking.has(t.id)} maxed={maxId === t.id} splitOpen={sp.open} splitSide={sp.side}
            heldTerminal={h.terminal} heldBrowser={h.browser} groupNote={view === 'ungrouped' ? groups.filter(g => g.tasks.includes(t.id)).map(groupLabel).join(', ') : ''} font={font[t.id] || 13} hideButton={canHide(view)} />;
        })}
      </div>
      {focusMode && <div className="fm-bar" title="Move the pointer to the top edge to show the tabs and toolbar"><span>Focus mode</span><button className="btn primary" onClick={() => setFocusMode(false)}>Exit {keyLabel('focusMode') && <kbd>{keyLabel('focusMode')}</kbd>}</button></div>}
    </div>
  );
}

interface WinActions {
  startDrag: (e: React.PointerEvent, id: string) => void; focus: (id: string) => void; toggleMax: (id: string) => void;
  toggleBrowser: (id: string) => void; setSplit: (id: string, s: Split) => void; toggleAsk: (id: string) => void;
  openPanel: Props['openPanel']; copyDebugRecord: (t: Task) => void; endTask: (t: Task) => void; setEnding: (id: string | null) => void;
  goTask: (id: string) => void; onSpinOff: Props['onSpinOff']; toast: Props['toast']; startsHere: (id: string) => boolean; hideWindow: (id: string) => void;
}
const NO_TASKS: Task[] = [];
interface WinProps {
  t: Task; accounts: Pick<Account, 'id' | 'name'>[]; i: number; act: React.RefObject<WinActions>; linkTasks: Task[]; cls: string; span: number; ending: boolean; asking: boolean; maxed: boolean;
  splitOpen: boolean; splitSide: Split['side']; heldTerminal: boolean; heldBrowser: boolean; groupNote: string; font: number; hideButton: boolean;
}
// One Canvas window. It draws again only when one of its props changes: its task object (the store keeps the object of a
// task that did not change), its place, or its own state in the Canvas. linkTasks is the task list only for a task
// with links (its link ports name other tasks), and an empty list that never changes for the others.
const CanvasWin = memo(function CanvasWin({ t, accounts, i, act, linkTasks, cls, span, ending, asking, maxed, splitOpen, splitSide, heldTerminal, heldBrowser, groupNote, font, hideButton }: WinProps) {
  const a = () => act.current!;
  const sp: Split = { open: splitOpen, side: splitSide };
  // Keep the frequent actions in the header. The menu holds the other actions.
  const showBrowser = canBrowse(t) && !t.openElsewhere && (t.status !== 'suspended' || !!t.startFailed) && !heldTerminal && !heldBrowser;
  const acts: { k: string; icon: React.ReactNode; text: string; title: string; on?: boolean; aria?: string; fn: () => void }[] = [];
  if (showBrowser) {
    acts.push({ k: 'browser', icon: '🌐', text: sp.open ? 'Close the browser here' : 'Show the browser here', on: sp.open, title: sp.open ? 'Close the browser here and show only the terminal. The browser keeps running.' : 'Open the browser of this task here, above a smaller terminal. A stopped browser starts.', fn: () => a().toggleBrowser(t.id) });
    if (sp.open) acts.push({ k: 'side', icon: sp.side === 'bottom' ? '◨' : '⬓', text: sp.side === 'bottom' ? 'Terminal at the right side' : 'Terminal in a strip below', title: sp.side === 'bottom' ? 'Put the terminal at the right side of the browser' : 'Put the terminal in a strip below the browser', fn: () => a().setSplit(t.id, { ...sp, side: sp.side === 'bottom' ? 'side' : 'bottom' }) });
  }
  acts.push({ k: 'btw', icon: 'BTW', text: 'Side question', on: asking, title: 'BTW: ask a separate agent a side question about this session. The running agent does not see it.', aria: 'BTW: side question about this session', fn: () => a().toggleAsk(t.id) });
  acts.push({ k: 'max', icon: maxed ? '⤡' : '⤢', text: maxed ? 'Restore the size' : 'Maximize', title: `Maximize (${keysText('maximize')})`, fn: () => a().toggleMax(t.id) });
  acts.push({ k: 'panel', icon: '☰', text: 'Task panel', title: 'Task panel', fn: () => a().openPanel(t.id) });
  acts.push({ k: 'debug', icon: '⚙', text: 'Copy the terminal debug record', title: 'Copy the terminal debug record: recent output sizes and escape sequences, without text. Use it when the terminal stops drawing.', fn: () => a().copyDebugRecord(t) });
  if (t.role !== 'controller') acts.push({ k: 'end', icon: '⏻', text: 'End & archive', title: t.openElsewhere ? 'End & archive: archives the task; the session in the other terminal keeps running' : 'End & archive: ends the tmux session and archives the task', fn: () => confirmEnd() ? a().setEnding(t.id) : a().endTask(t) });
  if (hideButton) acts.push({ k: 'hide', icon: <EyeOff />, text: 'Hide from this view', title: `${HIDE_TITLE} Shortcut: ${keysText('removeWindow')}.`, aria: 'Hide from this view', fn: () => a().hideWindow(t.id) });
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const direct = acts.filter(x => ['browser', 'btw', 'end'].includes(x.k));
  const extra = acts.filter(x => !['browser', 'btw', 'end'].includes(x.k));
  return (
    <div data-win={t.id} className={cls} style={{ order: i, ...(span ? { gridColumn: `span ${span}` } : {}) }} onMouseDown={() => { a().focus(t.id); if (t.status === 'unread') api.seen(t.id); }}>
      <div className="wh" onPointerDown={e => a().startDrag(e, t.id)} onDoubleClick={() => a().toggleMax(t.id)}>
        <span className="grip" title={`Drag to move this window between two others, or onto a group tab. Move it one place: ${keysText('windowEarlier')} / ${keysText('windowLater')}`}>⠿</span><span className="ix">{i + 1}</span><Dot s={t.status} /><CanvasLinkTitle t={t} tasks={linkTasks} onOpen={() => a().openPanel(t.id)} onGo={id => a().goTask(id)} />{groupNote && <span className="gmach" title={`This task is in ${groupNote}. The group belongs to a hidden machine.`}>{groupNote}</span>}<ManagerBadge id={t.id} />
        <PendingMarker taskId={t.id} small><WaitLabel taskId={t.id}><span className={`st st-label ${t.status}`}>{STATUS_LABEL[t.status]}</span></WaitLabel></PendingMarker>
        <ErrorMark t={t} /><UrgentBadge t={t} /><span className="canvas-agent" title={AGENT_NAME[t.agent]} aria-label={AGENT_NAME[t.agent]} tabIndex={0}>{t.agent === 'claude' ? 'CC' : t.agent === 'codex' ? 'CX' : 'AG'}</span><CanvasAccountChip task={t} accounts={accounts} /><RuntimeButton t={t} small onOpen={tab => a().openPanel(t.id, tab)} />
        {ending ? <><span className="sel-warn">End & archive?</span><button className="b" onClick={() => a().endTask(t)}>Yes, end it</button><button className="b" onClick={() => a().setEnding(null)}>Cancel</button></> : <>
        {(t.status === 'suspended' || t.openElsewhere) && <button className="b" onClick={() => a().openPanel(t.id)}>{t.openElsewhere ? 'Options…' : 'Resume…'}</button>}
        {direct.map(x => <button key={x.k} className={`b direct ${x.on ? 'on' : ''}`} title={x.title} aria-label={x.aria || x.text} onPointerDown={e => e.stopPropagation()} onClick={x.fn}>{x.k === 'end' ? 'End & archive' : x.icon}</button>)}
        <button ref={moreRef} className={`b wmore ${menuOpen ? 'on' : ''}`} aria-haspopup="true" aria-expanded={menuOpen} aria-label="Window menu" title="More actions, including Open Outbox" onPointerDown={e => e.stopPropagation()} onClick={() => setMenuOpen(o => !o)}>⋯</button>
        {menuOpen && <PopMenu anchor={moreRef.current} close={closeMenu} className="wmenu" label={`Window ${taskRef(t)}`}>
          <div className="wmenu-chips"><CanvasFailureChip task={t} accounts={accounts} /><MachineChip t={t} /><WhereChip t={t} /><BrowserAskChip t={t} /></div>
          <button className="mi" onClick={() => { setMenuOpen(false); a().openPanel(t.id, 'docs'); }}><span className="mi-ico" aria-hidden="true">▤</span>Open Outbox</button>
          {extra.map(x => <button key={x.k} className={`mi ${x.on ? 'on' : ''}`} title={x.title} aria-label={x.aria} onClick={() => { setMenuOpen(false); x.fn(); }}><span className="mi-ico">{x.icon}</span>{x.text}</button>)}
          <ManagerRoleButton t={t} variant="menu" toast={m => { setMenuOpen(false); a().toast(m); }} />
        </PopMenu>}</>}
      </div>
      {t.restartWhenDone && !t.restartFailed && <div className={`win-note${t.restartOverdue ? ' bad' : ''}`} title={t.restartWait}>{t.restartOverdue ? t.restartWait : `Waiting for the end of the turn ${t.restartFor || 'to restart the session'}.`}{t.restartOverdue && <button className="b" title="Ends the current turn and keeps the saved conversation." onClick={() => api.restart(t.id, 'now').catch(e => a().toast(String(e.message || e)))}>Restart now</button>}</div>}
      {t.startFailed && !t.restartFailed && <div className="win-note bad" title={t.startFailed}>Did not start. {t.startFailed}<button className="b" onClick={() => api.resume(t.id).catch(e => a().toast(String(e.message || e)))}>Try again</button></div>}
      {t.restartFailed && <div className="win-note bad">The restart failed: {t.restartFailed}<button className="b" title="Retries the restart with the approved settings and the saved conversation." onClick={() => api.restart(t.id, 'now').catch(e => a().toast(String(e.message || e)))}>Try again</button></div>}
      <div className={`wb ${sp.open && canBrowse(t) && !heldBrowser ? `split ${sp.side}` : ''}`}>{asking && <AskPanel task={t} close={() => a().toggleAsk(t.id)} onSpinOff={(x, y) => a().onSpinOff(x, y)} />}{t.openElsewhere ? <div className="empty" style={{ padding: 16 }}>Running in another terminal ({t.openElsewhere?.tty}). <button className="btn" onClick={() => a().openPanel(t.id)}>Options…</button></div>
        : t.status === 'suspended' && !t.startFailed ? <div className="empty" style={{ padding: 16 }}>Suspended. <button className="btn" onClick={() => a().openPanel(t.id)}>Resume…</button></div>
        // a tmux window has one size: while this task's panel shows its terminal, the tile waits
        : heldTerminal ? <div className="tile-in-panel"><div>The terminal shows in the Terminal tab of the task panel.</div><div className="sub">One terminal per task at a time, so neither is cut off. Another tab in the panel, or closing the panel, brings it back here.</div><button className="btn" onClick={() => a().openPanel(null)}>Show it here instead</button></div>
        // the terminal stays the last child, so opening or closing the browser does not mount it again
        : <>{sp.open && canBrowse(t) && !heldBrowser && <div className="wb-browser"><BrowserView id={t.id} title={`${taskRef(t)} ${t.title}`} autostart={a().startsHere(t.id)} remote={t.machine?.name} /></div>}
          <Terminal taskId={t.id} fontSize={font} onFocus={() => a().focus(t.id)} /></>}</div>
    </div>
  );
});

function NewGroupMenu({ tasks, onScreen, selected, close, done }: { tasks: Task[]; onScreen: string[]; selected: string[]; close: () => void; done: (g: Group) => void }) {
  const [name, setName] = useState('');
  const [from, setFrom] = useState<'sel' | 'screen' | 'empty'>(selected.length ? 'sel' : 'screen');
  const ok = async () => {
    if (!name.trim()) return;
    const list = from === 'sel' ? selected : from === 'screen' ? onScreen : [];
    done(await api.createGroup(name.trim(), list));
  };
  const nums = (l: string[]) => l.map(id => nameOf(tasks, id)).join(', ');
  return (
    <div className="gmenu" style={{ left: 12, top: 44 }} onKeyDown={e => { if (e.key === 'Escape') close(); if (e.key === 'Enter') ok(); }}>
      <h4>New group</h4>
      <input type="text" autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Name, e.g. Release 2.3, Friday, Auth" />
      <div style={{ marginTop: 10, color: 'var(--dim)' }}>Start with</div>
      {selected.length > 0 && <label className="opt"><input type="radio" checked={from === 'sel'} onChange={() => setFrom('sel')} /> the {selected.length} selected ({nums(selected)})</label>}
      <label className="opt"><input type="radio" checked={from === 'screen'} onChange={() => setFrom('screen')} /> the {onScreen.length} windows on screen now</label>
      <label className="opt"><input type="radio" checked={from === 'empty'} onChange={() => setFrom('empty')} /> nothing (add windows afterwards)</label>
      <div style={{ color: 'var(--dim)', fontSize: 11.5, marginTop: 6 }}>⌘-click window headers to select them. Drag a header onto a tab to add it later.</div>
      <div className="row"><button className="btn" onClick={close}>Cancel</button><button className="btn primary" onClick={ok}>Create and show</button></div>
    </div>
  );
}

// Another machine takes the group. Its tasks stay where they run, and a manager must be a task of the machine of the group.
function MoveGroup({ g, onMoved }: { g: Group; onMoved: (g: Group) => void }) {
  const others = useStore().machines.filter(m => m.id !== (g.machine?.id || 'local'));
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!others.length) return null;
  const name = others.find(m => m.id === to)?.name;
  const move = async () => { setBusy(true); setError(''); try { onMoved(await api.moveGroupToMachine(g.id, to)); } catch (e) { setError(String((e as Error).message || e)); setBusy(false); } };
  return <div style={{ margin: '8px 0' }}>
    <label style={{ color: 'var(--dim)' }}>Move this group to <select value={to} disabled={busy} onChange={e => { setTo(e.target.value); setError(''); }}>
      <option value="">Choose a machine</option>{others.map(m => <option key={m.id} value={m.id} disabled={!m.online}>{m.name}{m.online ? '' : ' (offline)'}</option>)}
    </select></label>
    {name && <><div className="sub">{name} keeps the group from now on. Its tasks stay on their machines.{g.manager ? ' The present manager loses the role.' : ''} Delegation and autonomous work of the group are off after the move.</div>
      <button className="btn" disabled={busy} onClick={() => void move()}>{busy ? 'Moving…' : 'Move group'}</button></>}
    {error && <div className="sel-warn" role="alert">{error}</div>}
  </div>;
}

function GroupMenu({ g, tasks, onHide, archiveCount, onArchiveAll, close, onDeleted, onMoved }: { onMoved: (g: Group) => void; g: Group; tasks: Task[]; onHide: (g: Group) => void; archiveCount: number; onArchiveAll: (g: Group, deleteGroup: boolean) => void; close: () => void; onDeleted: (g: Group) => void }) {
  const [name, setName] = useState(g?.name || '');
  if (!g) return null;
  return (
    <div className="gmenu" style={{ left: 12, top: 44 }} onKeyDown={e => { if (e.key === 'Escape') close(); }}>
      <h4>Group</h4>
      {g.machine && <div style={{ color: 'var(--dim)', margin: '0 0 8px' }}>This group belongs to {g.machine.name}. Your changes are saved there. Set its delegation and autonomous work on that machine.</div>}
      <input type="text" value={name} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { api.updateGroup(g.id, { name }); close(); } }} />
      <div style={{ color: 'var(--dim)', margin: '8px 0 2px' }}>Colour</div>
      <div className="colors">{GCOLORS.map(c => <i key={c} className={c === g.color ? 'on' : ''} style={{ background: c }} onClick={() => api.updateGroup(g.id, { color: c })} />)}</div>
      <ManagerScope group={g.id} tasks={tasks} />
      <MoveGroup key={g.id} g={g} onMoved={onMoved} />
      <div className="mi" onClick={() => { openInWindow('g:' + g.id); close(); }}>↗ Open in its own window</div>
      <div className="mi" onClick={() => onHide(g)}>Hide group <span style={{ color: 'var(--dim)' }}>(tasks are not affected)</span></div>
      {!g.machine && <div className="mi" title="The state of every set of linked tasks that holds a task of this group" onClick={() => { showLinkedWork({ group: g.id }); close(); }}>Show linked work</div>}
      <div className={`mi danger ${archiveCount ? '' : 'off'}`} title={archiveCount ? 'Ends every task in this group and archives it. You confirm first.' : 'No task in this group is left to archive'} onClick={() => { if (archiveCount) onArchiveAll(g, false); }}>Close and archive all ({archiveCount})</div>
      {archiveCount > 0 && <div className="mi danger" onClick={() => onArchiveAll(g, true)}>Close, archive all and delete group</div>}
      <div className="mi danger" onClick={async () => { const d = await api.deleteGroup(g.id); close(); onDeleted(d); }}>Delete group <span style={{ color: 'var(--dim)' }}>(tasks are not affected)</span></div>
      <div className="row"><button className="btn" onClick={close}>Close</button><button className="btn primary" onClick={() => { if (name.trim() && name !== g.name) api.updateGroup(g.id, { name: name.trim() }); close(); }}>Save</button></div>
    </div>
  );
}

// One confirmation and summary for both group archive actions. The task list is fixed when the user confirms.
// The combined action deletes the group only after all tasks archive. Its summary keeps the deleted group for undo.
function ArchiveAllPanel({ g, deleteGroup, groups, tasks, close, onDeleted, onRestored, onEnded, toast }: { g: Group; deleteGroup: boolean; groups: Group[]; tasks: Task[]; close: () => void; onDeleted: () => void; onRestored: () => void; onEnded: (ids: string[]) => void; toast: Props['toast'] }) {
  const plan = archivePlan(g, groups, tasks);
  const [run, setRun] = useState<null | { list: ArchiveTarget[]; finished: number; result?: ArchiveResult; deleted?: Group; deleteError?: string; restored?: 'running' | 'done' | string[] }>(null);
  const list = run ? run.list : plan.targets;
  const num = (id: string) => nameOf(tasks, id);
  const plural = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'}`;
  const restore = async (done: ArchiveResult['done'], deleted?: Group) => {
    setRun(r => r && { ...r, restored: 'running' });
    let failed: string[];
    try {
      failed = deleted ? await restoreGroupAndTasks(deleted, done, api.restoreGroup, api.setStatus) : await restoreAll(done, api.setStatus);
      if (deleted) onRestored();
    } catch (e) { toast(`Could not restore group “${groupLabel(g)}”: ${e instanceof Error ? e.message : String(e)}`); setRun(r => r && { ...r, restored: undefined }); return; }
    setRun(r => r && { ...r, restored: failed.length ? failed : 'done' });
    toast(failed.length ? `Could not restore ${failed.map(num).join(', ')}.` : `Restored ${deleted ? 'the group and ' : ''}${plural(done.length)} in ${groupLabel(g)}. Tasks that were set aside stay set aside. The others are suspended.`);
  };
  const start = async () => {
    const frozen = plan.targets;
    setRun({ list: frozen, finished: 0 });
    const outcome = deleteGroup
      ? await archiveAndDelete(g, frozen.map(x => x.task), api.kill, id => api.deleteGroup(id, true), finished => setRun(r => r && { ...r, finished }))
      : { archive: await archiveAll(frozen.map(x => x.task), api.kill, finished => setRun(r => r && { ...r, finished })) };
    const result = outcome.archive;
    setRun(r => r && { ...r, result, deleted: outcome.deleted, deleteError: outcome.deleteError });
    onEnded(result.done.map(d => d.id));
    if (outcome.deleted) onDeleted();
    if (outcome.deleted) toast(`Archived ${plural(result.done.length)} and deleted “${groupLabel(g)}”.`, { label: 'Restore group and tasks', fn: () => restore(result.done, outcome.deleted) });
    else if (result.done.length) toast(`Archived ${plural(result.done.length)} in ${g.name}.${result.failed.length ? ` ${result.failed.length} failed.` : ''}${outcome.deleteError ? ` Group deletion failed: ${outcome.deleteError}` : ''}`, { label: 'Restore all', fn: () => restore(result.done) });
    else toast(`Could not archive any task in ${g.name}.`);
  };
  const busy = !!run && !run.result;
  const risky = plan.working + plan.waiting;
  return (
    <div className="gmenu garch" style={{ left: 12, top: 44 }} onKeyDown={e => { if (e.key === 'Escape' && !busy) close(); }}>
      <h4>{deleteGroup ? 'Close, archive all and delete' : 'Close and archive all'} in “{g.name}”</h4>
      {!run && <>
        <div>This ends the tmux session of {plural(plan.targets.length)} and archives {plan.targets.length === 1 ? 'it' : 'them'}. {deleteGroup ? 'The group is deleted only after every task is archived.' : 'The group stays.'}</div>
        <div className="garch-sum">{plan.working} working now · {plan.waiting} waiting for you (needs you, stopped or review){plan.notRunning ? ` · ${plan.notRunning} not running (suspended or set aside)` : ''}</div>
        {risky > 0 && <div className="sel-warn garch-warn">⚠ {plural(risky)} {risky === 1 ? 'is' : 'are'} working or waiting for you. {risky === 1 ? 'Its' : 'Their'} running session ends now: a turn in progress stops and an open question is lost.</div>}
      </>}
      {busy && <div className="garch-sum">Archiving… {run.finished} of {run.list.length} done</div>}
      {run?.result && <div className="garch-sum">Archived {run.result.done.length} of {plural(run.list.length)} in {groupLabel(g)}.{run.result.failed.length ? ` ${run.result.failed.length} failed (listed below).` : ''}</div>}
      {run?.result && deleteGroup && <div className={run.deleted ? 'garch-sum' : 'sel-warn'}>{run.deleted ? 'The group was deleted.' : run.deleteError ? `The group stays. Deletion failed: ${run.deleteError}` : 'The group stays. Retry the failed tasks from this group.'}</div>}
      <div className="garch-list">{list.map(({ task: t, alsoIn }) => { const f = run?.result?.failed.find(x => x.id === t.id); const ok = run?.result?.done.some(x => x.id === t.id); return (
        <div key={t.id} className="garch-row"><Dot s={t.status} /><span className="n">{taskRef(t)}</span><span className="ti" title={t.title}>{t.title}</span>
          <span className={`st-label ${t.status}`}>{STATUS_LABEL[t.status]}</span>
          {alsoIn.length > 0 && <span className="garch-also">also in {alsoIn.join(', ')}</span>}
          {ok && <span className="garch-ok">archived</span>}{f && <span className="sel-warn">failed: {f.error}</span>}</div>); })}</div>
      {run?.result && run.result.done.length > 0 && <div className="garch-sum">Restore all sets them back as the single Restore does. They come back suspended and show on the canvas again after you resume them.</div>}
      {Array.isArray(run?.restored) && <div className="sel-warn">Could not restore {run.restored.map(num).join(', ')}.</div>}
      <div className="row">
        {!run && <><button className="btn" autoFocus onClick={close}>Cancel</button><button className="btn danger" disabled={!plan.targets.length} onClick={start}>{deleteGroup ? `Close, archive ${plural(plan.targets.length)} and delete ${g.name}` : `Close and archive ${plural(plan.targets.length)}`}</button></>}
        {run?.result && <>{run.result.done.length > 0 && <button className="btn" disabled={!!run.restored} onClick={() => restore(run.result!.done, run.deleted)}>{run.restored === 'done' ? 'Restored' : run.restored === 'running' ? 'Restoring…' : run.deleted ? 'Restore group and tasks' : `Restore all (${run.result.done.length})`}</button>}<button className="btn primary" onClick={close}>Close</button></>}
      </div>
    </div>
  );
}
