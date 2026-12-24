// Opens instantly and offline. Each version is saved as one complete set, so old and new files never mix.
// Change VERSION with every release: that is what tells devices to update.
// Other apps on the same github.io address share this storage, so only touch our own caches.
const VERSION = 'v8', PREFIX = 'quicknotes-', CACHE = PREFIX + VERSION;
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest',
  'fonts/jetbrains-mono-latin-400-normal.woff2', 'fonts/jetbrains-mono-latin-700-normal.woff2',
  'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => e.waitUntil(
  // 'reload' skips the browser's own cache, which GitHub Pages lets it keep for a while.
  caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil((async () => {
  const old = (await caches.keys()).filter(k => k.startsWith(PREFIX) && k !== CACHE);
  await Promise.all(old.map(k => caches.delete(k)));
  await self.clients.claim();
  // Reload open windows into the new version. Not awaited: the reload itself waits for this step to finish.
  if (old.length) self.clients.matchAll({ type: 'window' }).then(ws => ws.forEach(w => w.navigate(w.url).catch(() => {})));
})()));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request, { ignoreSearch: true })).then(hit => hit || fetch(e.request)));
});
