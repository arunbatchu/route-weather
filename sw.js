// Caches the app's own files so it opens offline. Weather, routes and map tiles
// are never cached here: the app decides how old is too old and says so.
const CACHE = 'route-rain-v1';
const SHELL = ['./', 'app.css', 'manifest.webmanifest', 'js/app.js', 'js/config.js', 'js/lib.js', 'js/net.js', 'js/radar.js',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css', 'icons/icon-192.png'];

self.addEventListener('install', e => e.waitUntil(
  caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())));

self.addEventListener('activate', e => e.waitUntil(
  // Only our own old caches: other GitHub Pages projects share this origin.
  caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('route-rain-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const net = fetch(e.request).then(res => { if (res.ok) cache.put(e.request, res.clone()); return res; });
    net.catch(() => {});
    const saved = await cache.match(e.request, { ignoreSearch: true });
    if (!saved) return net;
    // Newest version when the network is quick, saved copy when it is not.
    const slow = new Promise(r => setTimeout(r, 2500, saved));
    return Promise.race([net.catch(() => saved), slow]);
  })());
});
