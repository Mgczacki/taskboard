// The phone layout (docs/phone-app-plan.md): four tabs at the bottom of the screen.
// - Waiting: the Waiting page of the desktop, with the same cards and the same decisions.
// - Tasks: a short list (Needs you, Working, Done, Other). A tap opens the status, the last screen lines and a message box.
//   Browser opens the task's Chrome on the full screen (PhoneBrowser.tsx).
// - Controller: the same view for the controller, as a chat.
// - Phone: this phone's pairing, its notifications, add to home screen, and the desktop layout.
// A notification opens /?phone-task=<id> (that task) or /#waiting (server/web-push.ts).
import { taskRef } from '../address';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Task } from '../api';
import { ATTN, api, fmtWait, useStore } from '../api';
import { quietTaskIds } from '../dismiss';
import { WaitingPage, waitingRows } from './Waiting';
import { Dot, StatusLabel } from './ui';
import { PhoneBrowser } from './PhoneBrowser';
import * as pwa from '../pwa';
import type { PhoneSession } from '../pwa';

type Tab = 'waiting' | 'tasks' | 'controller' | 'phone';
const TABS: { id: Tab; label: string }[] = [{ id: 'waiting', label: 'Waiting' }, { id: 'tasks', label: 'Tasks' }, { id: 'controller', label: 'Controller' }, { id: 'phone', label: 'Phone' }];
// terminal color codes and title sequences, which a <pre> cannot show
export const plain = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b[()][A-Z0-9]/g, '').replace(/\r/g, '');

// The sections of the task list, in this order. Archived tasks are not shown.
export function sections(tasks: Task[]): { title: string; tasks: Task[] }[] {
  const live = tasks.filter(t => t.status !== 'archived' && t.role !== 'controller');
  const by = (f: (t: Task) => boolean) => live.filter(f).sort((a, b) => b.statusAt.localeCompare(a.statusAt));
  return [
    { title: 'Needs you', tasks: by(t => ATTN.includes(t.status)) },
    { title: 'Working', tasks: by(t => t.status === 'working') },
    { title: 'Done', tasks: by(t => t.status === 'unread') },
    { title: 'Other', tasks: by(t => !ATTN.includes(t.status) && !['working', 'unread'].includes(t.status)) },
  ].filter(s => s.tasks.length);
}

function useToast() {
  const [items, setItems] = useState<{ id: number; text: string }[]>([]);
  const toast = useCallback((text: string) => {
    const id = Date.now() + Math.random();
    setItems(l => [...l, { id, text }]);
    setTimeout(() => setItems(l => l.filter(x => x.id !== id)), 5000);
  }, []);
  return { toast, view: <div className="ph-toasts" role="status">{items.map(t => <div key={t.id} className="ph-toast" onClick={() => setItems(l => l.filter(x => x.id !== t.id))}>{t.text}</div>)}</div> };
}

export function PhoneApp({ session }: { session: PhoneSession }) {
  const { tasks: allTasks, approvals, pending, dismissedPending, dismissals, connected } = useStore();
  const q = new URLSearchParams(location.search);
  const [tab, setTabRaw] = useState<Tab>(() => q.get('phone-task') === 'controller' ? 'controller' : q.get('phone-task') ? 'tasks' : location.hash === '#waiting' ? 'waiting' : (localStorage.getItem('tb-phone-tab') as Tab) || 'waiting');
  const [openId, setOpenId] = useState<string | null>(() => { const id = q.get('phone-task'); return id && id !== 'controller' ? id : null; });
  const { toast, view: toasts } = useToast();
  const setTab = (t: Tab) => { setTabRaw(t); if (t !== 'tasks') setOpenId(null); try { localStorage.setItem('tb-phone-tab', t); } catch { /* storage off */ } };
  // a phone has no room for a terminal under each card; the user can still turn it on. This runs before the Waiting
  // page reads the setting (a state initializer runs before the children render).
  useState(() => { try { if (localStorage.getItem('tb-phone-term-default') === null) { localStorage.setItem('tb-waiting-term', 'off'); localStorage.setItem('tb-phone-term-default', '1'); } } catch { /* storage off */ } return 0; });
  useEffect(() => { document.body.classList.add('phone'); return () => document.body.classList.remove('phone'); }, []);
  // drop the notice parameters from the address, so a reload opens the tab that was last used
  useEffect(() => { if (q.has('phone-task') || q.has('source')) history.replaceState(null, '', location.pathname); }, []);
  // a revoked phone: the socket closes with 401. Read the session again and show the pairing screen.
  useEffect(() => {
    if (connected || session.via !== 'phone') return;
    const timer = setTimeout(() => { void pwa.readSession().then(s => { if (s.via === 'phone' && !s.paired) location.reload(); }); }, 3000);
    return () => clearTimeout(timer);
  }, [connected]);
  const controller = allTasks.find(t => t.role === 'controller' && !t.machine);
  const tasks = useMemo(() => allTasks.filter(t => t.role !== 'controller'), [allTasks]);
  const quiet = useMemo(() => quietTaskIds(tasks, pending, dismissedPending, dismissals), [tasks, pending, dismissedPending, dismissals]);
  const waiting = useMemo(() => waitingRows(tasks, approvals, pending, quiet, allTasks).length, [tasks, allTasks, approvals, pending, quiet]);
  const needs = tasks.filter(t => ATTN.includes(t.status) && !quiet.has(t.id)).length;
  useEffect(() => { document.title = (waiting ? `(${waiting}) ` : '') + 'Taskboard'; }, [waiting]);
  const openTask = (id: string) => { if (id === 'controller') { setTab('controller'); return; } setTabRaw('tasks'); setOpenId(id); };
  const open = openId ? allTasks.find(t => t.id === openId) : undefined;

  return <div className="ph-app">
    {!connected && <div className="ph-offline" role="status">Not connected to Taskboard. It tries again by itself.</div>}
    <main className="ph-main">
      {tab === 'waiting' && <div className="ph-waiting"><WaitingPage tasks={tasks} allTasks={allTasks} openTask={openTask} openController={() => setTab('controller')} toast={toast} /></div>}
      {tab === 'tasks' && (open ? <TaskView t={open} back={() => setOpenId(null)} toast={toast} /> : <TaskList tasks={tasks} open={setOpenId} />)}
      {tab === 'controller' && (controller && controller.status !== 'suspended' ? <TaskView t={controller} chat toast={toast} /> : <StartController toast={toast} />)}
      {tab === 'phone' && <PhoneTab session={session} toast={toast} />}
    </main>
    <nav className="ph-tabs">
      {TABS.map(x => <button key={x.id} className={tab === x.id ? 'on' : ''} onClick={() => setTab(x.id)} aria-current={tab === x.id ? 'page' : undefined}>
        {x.label}{x.id === 'waiting' && waiting > 0 && <span className="ph-badge" aria-label={`${waiting} waiting`}>{waiting}</span>}
        {x.id === 'tasks' && needs > 0 && <span className="ph-badge" aria-label={`${needs} need you`}>{needs}</span>}
      </button>)}
    </nav>
    {toasts}
  </div>;
}

function TaskList({ tasks, open }: { tasks: Task[]; open: (id: string) => void }) {
  const list = sections(tasks);
  if (!list.length) return <div className="ph-empty">No tasks yet. Start a task on the Mac, or ask the controller.</div>;
  return <div className="ph-list">{list.map(s => <section key={s.title}>
    <h2>{s.title}<span>{s.tasks.length}</span></h2>
    {s.tasks.map(t => <button key={t.id} className="ph-row" onClick={() => open(t.id)}>
      <Dot s={t.status} />
      <span className="ph-row-main"><b>{taskRef(t)} {t.title}</b>{(t.ask || t.now) && <small>{t.ask || t.now}</small>}</span>
      <span className="ph-row-side"><StatusLabel s={t.status} /><small>{fmtWait(t.waitMin)}</small></span>
    </button>)}
  </section>)}</div>;
}

// the last screen lines of a task, read again every 2.5 s while the page is visible
function useScreen(id: string, lines = 120) {
  const [text, setText] = useState(''), [err, setErr] = useState('');
  useEffect(() => {
    let stop = false;
    const read = async () => {
      if (document.hidden) return;
      try {
        const r = await fetch(`/api/tasks/${encodeURIComponent(id)}/peek?lines=${lines}`);
        if (!r.ok) { setErr(r.status === 404 ? 'No screen: the task is not running.' : `HTTP ${r.status}`); return; }
        const t = plain(await r.text()).replace(/\n+$/, '');
        if (!stop) { setText(t); setErr(''); }
      } catch { if (!stop) setErr('Not reachable.'); }
    };
    void read();
    const timer = setInterval(read, 2500);
    const vis = () => { if (!document.hidden) void read(); };
    document.addEventListener('visibilitychange', vis);
    return () => { stop = true; clearInterval(timer); document.removeEventListener('visibilitychange', vis); };
  }, [id, lines]);
  return { text, err };
}

function TaskView({ t, back, chat, toast }: { t: Task; back?: () => void; chat?: boolean; toast: (s: string) => void }) {
  const { text, err } = useScreen(t.id);
  const [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const [browser, setBrowser] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  useEffect(() => { const el = pre.current; if (el && atEnd.current) el.scrollTop = el.scrollHeight; }, [text]);
  const send = async () => {
    const body = msg.trim(); if (!body) return;
    setBusy(true);
    try {
      const r = await api.send(t.id, body) as { delivery?: string; reason?: string };
      setMsg('');
      toast(r?.delivery === 'queued' ? `Queued: ${r.reason || 'it is typed when the input box is free.'}` : 'Sent.');
    } catch (e) { toast(String((e as Error).message || e)); }
    setBusy(false);
  };
  const stopped = ['suspended', 'parked', 'archived'].includes(t.status);
  return <div className="ph-task">
    <header className="ph-task-head">
      {back && <button className="btn ghost" onClick={back} aria-label="Back to the task list">‹ Tasks</button>}
      <div className="ph-task-title"><Dot s={t.status} /><b>{chat ? 'Controller' : `${taskRef(t)} ${t.title}`}</b></div>
      <StatusLabel s={t.status} />
      {!chat && <button className="btn" onClick={() => setBrowser(true)}>Browser</button>}
    </header>
    {browser && <PhoneBrowser key={t.id} id={t.id} title={`${taskRef(t)} ${t.title}`} onClose={() => setBrowser(false)} />}
    {(t.ask || t.statusSource) && <div className="ph-task-ask">{t.ask && <b>{t.ask}</b>}{t.statusSource && <small>{t.statusSource}</small>}</div>}
    <pre ref={pre} className="ph-screen" onScroll={e => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>{text || err || 'Reading the screen…'}</pre>
    {stopped && !chat && <div className="ph-task-ask"><button className="btn" onClick={() => api.resume(t.id).then(() => toast('Resumed.'), e => toast(String(e.message || e)))}>Resume the task</button></div>}
    <form className="ph-compose" onSubmit={e => { e.preventDefault(); void send(); }}>
      <textarea value={msg} onChange={e => setMsg(e.target.value)} placeholder={chat ? 'Message the controller' : 'Message this task'} rows={2} enterKeyHint="send" />
      <button className="btn primary" disabled={busy || !msg.trim()}>{busy ? '…' : 'Send'}</button>
    </form>
  </div>;
}

function StartController({ toast }: { toast: (s: string) => void }) {
  const [busy, setBusy] = useState(false);
  return <div className="ph-empty">
    <p>The controller is not running.</p>
    <button className="btn primary" disabled={busy} onClick={() => { setBusy(true); api.startController().then(() => setBusy(false), e => { setBusy(false); toast(String(e.message || e)); }); }}>{busy ? 'Starting…' : 'Start the controller'}</button>
  </div>;
}

const subscribeInstall = (f: () => void) => pwa.onInstallChange(f);
function PhoneTab({ session, toast }: { session: PhoneSession; toast: (s: string) => void }) {
  const canInstall = useSyncExternalStore(subscribeInstall, pwa.canInstall);
  const [device, setDevice] = useState(session.device);
  const [busy, setBusy] = useState(false);
  const phone = session.via === 'phone';
  const run = async (f: () => Promise<unknown>, done?: string) => { setBusy(true); try { await f(); if (done) toast(done); } catch (e) { toast((e as Error).message); } setBusy(false); };
  const refresh = async () => { const s = await pwa.readSession(); setDevice(s.device); };
  return <div className="ph-settings">
    <section>
      <h2>This phone</h2>
      {phone ? <p>Paired as <b>{device?.name}</b>{device?.created && <> on {new Date(device.created).toLocaleDateString()}</>}. The Mac can revoke it in Settings › Phone access.</p>
        : <p>This page runs on the Mac address (<code>{location.host}</code>), not through phone access. Pairing and push notifications work only at the https phone address.</p>}
    </section>
    <section>
      <h2>Notifications</h2>
      <p>A notice comes for a new approval card, a task that needs your input, and a task that finished. It shows the task number and title only.</p>
      {!pwa.pushSupported() ? <p className="ph-note">This browser cannot get push notifications here. Use Chrome at the https phone address.</p>
        : device?.push ? <div className="ph-btns">
          <button className="btn" disabled={busy} onClick={() => run(async () => { const r = await pwa.pushTest(); toast(r.result === 'sent' ? 'Test sent. It can take a few seconds.' : r.result); })}>Send a test</button>
          <button className="btn" disabled={busy} onClick={() => run(async () => { await pwa.pushOff(); await refresh(); }, 'Notifications are off.')}>Turn off</button>
        </div> : <button className="btn primary" disabled={busy || !session.pushKey} onClick={() => run(async () => { await pwa.pushOn(session.pushKey!); await refresh(); }, 'Notifications are on.')}>Turn on notifications</button>}
    </section>
    <section>
      <h2>Home screen</h2>
      {pwa.installed() ? <p>Taskboard runs as an app on this phone.</p>
        : canInstall ? <button className="btn primary" onClick={() => void pwa.install()}>Add to home screen</button>
          : <p>In Chrome, open the menu (⋮) and select <b>Add to home screen</b> or <b>Install app</b>.</p>}
    </section>
    <section>
      <h2>Layout</h2>
      <button className="btn" onClick={() => { pwa.setLayout('desktop'); location.replace('/?phone=0'); }}>Use the desktop layout</button>
    </section>
    {phone && <section>
      <h2>Forget this phone</h2>
      <p>This removes the phone's access. You need a new pairing code to come back.</p>
      <button className="btn danger" disabled={busy} onClick={() => { if (confirm('Forget this phone? You need a new pairing code to come back.')) void run(async () => { await pwa.pushOff().catch(() => {}); await pwa.forget(); location.replace('/'); }); }}>Forget this phone</button>
    </section>}
  </div>;
}
