// Service worker: the app works offline after the first visit. On install it stores everything the phone needs
// (app code, MediaPipe runtime, the lite pose model; list written by the build into precache.json). Requests are served
// from that store first; anything else (the full / heavy model when chosen) is stored the first time it loads.
// A new version installs in the background and waits until the app tells it to take over (never during a session).
const VERSION = new URL(self.location).searchParams.get('v') || 'dev';
const CACHE = `bv-${VERSION}`;

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const list = await (await fetch('precache.json', { cache: 'no-store' })).json();
    const cache = await caches.open(CACHE);
    await cache.addAll(list.files.map((f) => new Request(f, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('bv-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => { if (e.data === 'skip-waiting') self.skipWaiting(); });

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // The version list must always come from the network: a stored copy would pin the app to the old version forever.
  if (url.pathname.endsWith('/precache.json') || url.pathname.endsWith('/sw.js')) return;
  const page = req.mode === 'navigate';
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(page ? 'index.html' : req, { ignoreSearch: page });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') cache.put(req, res.clone()); // e.g. the full or heavy model, the first time it is used
      return res;
    } catch (err) {
      if (page) { const shell = await cache.match('index.html'); if (shell) return shell; }
      throw err;
    }
  })());
});
