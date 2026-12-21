/**
 * Service Worker — Fuel Log PWA
 * Caches static app shell for instant home-screen launch; always hits network for Apps Script API.
 */

const CACHE = 'fuel-log-v1';
const SHELL = [
    './',
    './index.html',
    './styles.css',
    './app.js',
    './manifest.json',
];

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (event.request.method !== 'GET' || url.hostname !== location.hostname) {
        return; // Network-only for Apps Script API calls and POSTs
    }
    event.respondWith(
        caches.match(event.request).then(cached => {
            const networkFetch = fetch(event.request)
                .then(resp => {
                    if (resp && resp.ok) {
                        const clone = resp.clone();
                        caches.open(CACHE).then(c => c.put(event.request, clone));
                    }
                    return resp;
                })
                .catch(() => cached);
            return cached || networkFetch;
        })
    );
});
