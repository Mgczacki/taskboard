// A link to http://127.0.0.1:<port> that an agent on another machine wrote points at that machine. The server opens a
// listener on this machine and passes the page through (server/peer-pages.ts). Other links open as they are.
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i;
export const isRemotePage = (url: string, taskId: string) => taskId.includes('~') && LOOPBACK.test(url);

export function openWebLink(url: string, taskId: string) {
  if (!isRemotePage(url, taskId)) { window.open(url, '_blank', 'noopener'); return; }
  void openRemotePage(url, taskId);
}
async function openRemotePage(url: string, task: string) {
  const wait = setTimeout(() => notice('Opening the page of the other machine…'), 600);
  try {
    const r = await fetch('/api/machine-pages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task, url }) });
    const data = await r.json().catch(() => ({})) as { url?: string; error?: string };
    if (!r.ok || !data.url) throw new Error(data.error || `Taskboard answered ${r.status}.`);
    clearTimeout(wait); notice('');
    const w = window.open(data.url, '_blank');
    if (w) w.opener = null;
    // the app opens the page in the browser and returns no window; a browser returns none when it blocks the tab
    else if (!/Electron/i.test(navigator.userAgent)) notice('The browser blocked the new tab.', data.url);
  } catch (e) { clearTimeout(wait); notice((e as Error).message); }
}

let shown: HTMLElement | null = null, timer: ReturnType<typeof setTimeout> | undefined;
function notice(text: string, link?: string) {
  shown?.remove(); shown = null; clearTimeout(timer);
  if (!text) return;
  const el = shown = document.createElement('div');
  el.className = 'banner page-notice'; el.setAttribute('role', 'status'); el.textContent = text + ' ';
  if (link) { const a = document.createElement('a'); a.href = link; a.target = '_blank'; a.rel = 'noreferrer'; a.textContent = 'Open the page'; a.onclick = () => notice(''); el.appendChild(a); }
  document.body.appendChild(el);
  timer = setTimeout(() => notice(''), 12000);
}
