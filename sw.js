const CACHE_NAME = 'synthesis-pwa-v120';
const ASSETS = [
  '/',
  '/index.html',
  '/static/clinic_sync_ai.js',
  '/static/sql-wasm.js',
  '/static/sql-wasm.wasm',
  '/static/mm/remedy_index.json',
  '/static/mm/boericke.json',
  '/static/mm/allen_keynotes.json',
  '/static/mm/relationships.json',
  '/static/mm/organon.json'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = e.request.url;
  if (
    url.includes('googleapis.com') ||
    url.includes('firebase') ||
    url.includes('accounts.google.com') ||
    url.includes('generativelanguage')
  ) {
    return;
  }
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((resp) => {
        if (resp && resp.ok && resp.status === 200) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone)).catch(() => {});
        }
        return resp;
      })
      .catch(() => caches.match(e.request))
  );
});
