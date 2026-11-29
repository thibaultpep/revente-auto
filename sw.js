// Revente — service worker : coquille de l'appli disponible hors ligne.
const VERSION = 'revente-v11';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'css/app.css?v=11', 'js/app.js?v=11', 'js/config.js',
  'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Réseau d'abord (dernière version), cache si hors ligne. Les appels Supabase ne passent pas ici.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(req, { cache: 'no-cache' }).then((res) => { // revalide auprès de GitHub : toujours la dernière version
      if (res.ok && res.type === 'basic') {
        const copie = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copie));
      }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))),
  );
});
