// Keeps the app's own files on the phone so it opens with no internet.
const CACHE = 'pdf-sign-b158ddea36';
const FILES = ["./", "index.html", "manifest.webmanifest", "pdf.worker.min.js", "pdf.min.js", "pdf-lib.min.js", "core.js", "app.js", "icon-192.png", "icon-512.png", "icon-maskable-192.png", "icon-maskable-512.png", "apple-touch-icon.png", "fonts/overpass-latin-400-normal.woff2", "fonts/overpass-latin-600-normal.woff2", "fonts/overpass-latin-800-normal.woff2", "fonts/dancing-script-latin-600-normal.woff2", "fonts/caveat-latin-600-normal.woff2", "fonts/great-vibes-latin-400-normal.woff2"];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request).catch(() => caches.match('index.html'))));
});
