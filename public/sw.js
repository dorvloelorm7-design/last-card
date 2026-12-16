// Minimal service worker: lets the game install as an app. Network first, so updates always arrive.
const C = 'lastcard-shell-1';
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || r.mode !== 'navigate') return;
  e.respondWith(fetch(r).then(res => { const cp = res.clone(); caches.open(C).then(c => c.put('/', cp)).catch(() => {}); return res; }).catch(() => caches.match('/').then(m => m || new Response('You are offline. Reconnect to play.', { status: 503 }))));
});
