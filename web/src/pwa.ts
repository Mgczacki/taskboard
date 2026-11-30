// The phone app (docs/phone-app-plan.md): the session, the service worker, the install prompt and Web Push.
// This file does not import api.ts: api.ts opens /ws/events when it loads, and a phone that is not paired gets 401.
export interface PhoneDevice { id: string; name: string; created: string; lastSeen?: string; login?: string; userAgent?: string; push: boolean; pushAt?: string }
// GET /api/phone/session (server/phone.ts). via 'local': the page on 127.0.0.1. via 'phone': the phone listener.
export interface PhoneSession { via: 'local' | 'phone'; paired?: boolean; device?: PhoneDevice; pushKey?: string }

export async function readSession(): Promise<PhoneSession> {
  try {
    const r = await fetch('/api/phone/session', { cache: 'no-store' });
    if (r.ok) return await r.json();
  } catch { /* the server is not reachable: the page shows its own state */ }
  return { via: location.protocol === 'https:' ? 'phone' : 'local', paired: location.protocol !== 'https:' };
}

// The phone layout: on the phone address, with ?phone=1, or on a narrow touch screen. "Desktop layout" in the Phone tab
// saves tb-layout=desktop for this browser.
export function phoneLayout(s: PhoneSession, search = location.search): boolean {
  const q = new URLSearchParams(search);
  if (q.get('phone') === '1') return true;
  if (q.get('phone') === '0' || q.get('solo') === '1') return false;
  let saved: string | null = null;
  try { saved = localStorage.getItem('tb-layout'); } catch { /* storage off */ }
  if (saved === 'desktop') return false;
  if (saved === 'phone' || s.via === 'phone') return true;
  return typeof matchMedia === 'function' && matchMedia('(max-width: 600px) and (pointer: coarse)').matches;
}
export function setLayout(layout: 'phone' | 'desktop' | null) {
  try { if (layout) localStorage.setItem('tb-layout', layout); else localStorage.removeItem('tb-layout'); } catch { /* storage off */ }
}

// Only on an https origin: the desktop page on 127.0.0.1 keeps working without a service worker.
export function registerServiceWorker() {
  if (location.protocol !== 'https:' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch(() => { /* the page works without it */ });
}

// ---------- add to home screen ----------
interface InstallPrompt extends Event { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }
let installEvent: InstallPrompt | null = null;
const installSubs = new Set<() => void>();
export function watchInstall() {
  addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e as InstallPrompt; installSubs.forEach(f => f()); });
  addEventListener('appinstalled', () => { installEvent = null; installSubs.forEach(f => f()); });
}
export const canInstall = () => !!installEvent;
export const installed = () => typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches;
export function onInstallChange(f: () => void) { installSubs.add(f); return () => { installSubs.delete(f); }; }
export async function install(): Promise<boolean> {
  if (!installEvent) return false;
  const e = installEvent; installEvent = null;
  await e.prompt();
  const choice = await e.userChoice;
  installSubs.forEach(f => f());
  return choice.outcome === 'accepted';
}

// ---------- Web Push ----------
export const pushSupported = () => location.protocol === 'https:' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const keyBytes = (b64u: string) => {
  const s = atob(b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - b64u.length % 4) % 4));
  return Uint8Array.from(s, c => c.charCodeAt(0));
};
async function post(path: string, body: unknown) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}
export async function pushOn(publicKey: string): Promise<void> {
  if (!pushSupported()) throw new Error('This browser cannot get push notifications here. Use Chrome at the https phone address.');
  if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in the site settings of the browser.');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // a subscription for another server key cannot be used
  if (sub && sub.options.applicationServerKey && new Uint8Array(sub.options.applicationServerKey).join() !== keyBytes(publicKey).join()) { await sub.unsubscribe(); sub = null; }
  sub = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await post('/api/phone/push', { subscription: sub.toJSON() });
}
export async function pushOff(): Promise<void> {
  try { const reg = await navigator.serviceWorker.ready; await (await reg.pushManager.getSubscription())?.unsubscribe(); } catch { /* none */ }
  await post('/api/phone/push', { subscription: null });
}
export const pushTest = () => post('/api/phone/push/test', {}) as Promise<{ result: string }>;
export const forget = () => post('/api/phone/forget', {});
export const pair = (code: string, name: string) => post('/api/phone/pair', { code, name }) as Promise<{ device: PhoneDevice }>;

// The default name of this phone: the model from the user agent, or "Android phone"
export function defaultName(ua = navigator.userAgent): string {
  const m = /Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(ua);
  const model = m?.[1]?.trim();
  return model && model !== 'K' ? model : /Android/.test(ua) ? 'Android phone' : /iPhone/.test(ua) ? 'iPhone' : 'Phone';
}
