// Lets the installed app open with no connection. Takes the newest files when online.
const CACHE = 'understudy-5';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'ui.js', 'chat.js', 'mode.js', 'mic.js', 'icon.svg', 'icon-180.png', 'manifest.webmanifest',
  'core/core.js', 'core/store.js', 'core/providers.js', 'core/prompts.js', 'core/research.js', 'core/cards.js', 'core/codes.js', 'core/game.js', 'core/tuning.js', 'core/cost.js', 'core/backup.js', 'core/speech.js', 'core/images.js', 'core/starter.js', 'core/disk-browser.js', 'core/qrcode.js',
  'fonts/literata-latin-wght-normal.woff2', 'fonts/literata-latin-wght-italic.woff2', 'fonts/schibsted-grotesk-latin-wght-normal.woff2'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy))); }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) ?? Response.error()));
});
