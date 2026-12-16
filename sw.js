// Offline support: keeps a copy of the app's own files so it opens without internet.
// (The data copy is kept by store.js in localStorage.) Bump VERSION when files change.
const VERSION = 'fh-3.3.0';
const SHELL = ['./', './index.html', './app.css', './app.js', './store.js', './config.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Same-site GET only (the Google API is POST to another site, so it is never touched).
// Try the network first so updates show up; if it is slow (>3 s) or offline, use the saved copy.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const net = fetch(e.request).then((r) => {
      if (r.ok) cache.put(e.request, r.clone());
      return r;
    });
    const saved = await cache.match(e.request, { ignoreSearch: true });
    if (!saved) return net;
    return Promise.race([
      net.catch(() => saved),
      new Promise((res) => setTimeout(() => res(saved), 3000)),
    ]);
  })());
});
