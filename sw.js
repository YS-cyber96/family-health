// Offline support + fast start: keeps a copy of the app's own files.
// (The data copy is kept by store.js in localStorage.) Bump VERSION when files change.
const VERSION = 'fh-3.13.0';
const SHELL = ['./', './index.html', './app.css', './app.js', './store.js', './config.js',
  './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png'];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's HTTP cache, so a new version never stores old files.
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== FONTS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Same-site GET only (the Google API is POST to another site, so it is never touched).
// The saved copy opens instantly (no waiting for the network); a fresh copy is fetched in the
// background. New versions arrive as a new sw.js (VERSION changes) and the app switches to them
// the next time it is put away (see app.js, updateReady).
// Web fonts (Google Fonts) never change once published: keep them forever, so they work offline too.
const FONTS = 'fh-fonts';
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.open(FONTS).then(async (cache) => {
      const saved = await cache.match(e.request);
      if (saved) return saved;
      const r = await fetch(e.request);
      if (r.ok || r.type === 'opaque') cache.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const saved = await cache.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then((r) => {
      if (r.ok) cache.put(e.request, r.clone());
      return r;
    });
    if (saved) {
      e.waitUntil(net.catch(() => {}));
      return saved;
    }
    return net;
  })());
});
