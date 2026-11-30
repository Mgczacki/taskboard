// The service worker of the phone app (docs/phone-app-plan.md). The page registers it only on an https origin (the
// phone address through tailscale serve), so the desktop page on 127.0.0.1 never runs it.
// - It caches the app files only: the page (network first, so a new build shows at once) and /assets/* (hashed names,
//   cache first). It never caches /api or /ws: task data stays on the Mac.
// - It shows the Web Push notices of server/web-push.ts and opens the page when you tap one.
const CACHE = 'taskboard-app-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return;
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    })));
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put('/', copy)); }
      return res;
    }).catch(() => caches.match('/').then(hit => hit || new Response('Taskboard is not reachable. Check that the Mac is on and on your tailnet.', { status: 503, headers: { 'content-type': 'text/plain' } }))));
  }
});

self.addEventListener('push', event => {
  let m = { title: 'Taskboard', body: '', tag: 'taskboard', url: '/' };
  try { m = { ...m, ...event.data.json() }; } catch { /* a push with no data */ }
  event.waitUntil(self.registration.showNotification(m.title, { body: m.body, tag: m.tag, renotify: true, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: m.url } }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (new URL(c.url).origin === location.origin) return c.navigate(target).then(w => (w || c).focus());
    return self.clients.openWindow(target);
  }));
});
