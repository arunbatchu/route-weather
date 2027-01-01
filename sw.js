// Caches the app's own files so it opens offline. Weather, routes and map tiles
// are never cached here: the app decides how old is too old and says so.
// Set by `npm run stamp`; must change whenever a file below does, or phones keep the old one.
const CACHE = 'route-rain-a5c830c644dd';
const SHELL = ['./', 'app.css', 'manifest.webmanifest', 'js/app.js', 'js/config.js', 'js/lib.js', 'js/net.js', 'js/radar.js', 'js/forecast.js', 'js/here.js', 'js/touch.js',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css', 'icons/icon-192.png'];

self.addEventListener('install', e => e.waitUntil(
  caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())));

self.addEventListener('activate', e => e.waitUntil(
  // Only our own old caches: other GitHub Pages projects share this origin.
  caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('route-rain-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));

// Saved copy first, so one version's files are never mixed with another's.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request, { ignoreSearch: true })).then(hit => hit || fetch(e.request)));
});
