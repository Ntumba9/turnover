/**
 * The app itself, kept on the phone.
 *
 * A housekeeper in a corridor with no signal can reload the page or unlock the
 * phone and open it again, and the app has to come up: the rooms are already on
 * the device, but the code that draws them came from the network every time.
 *
 * Network first, always: an online phone gets the build that is deployed now,
 * not last week's. The copy is only ever used when the network is not there.
 * Nothing under the API is cached here. The rooms have their own copy in
 * IndexedDB, and a second, staler one in the cache would be a lie.
 */

const CACHE = 'turnover-shell-1';
const SHELL = ['/', '/app.css', '/js/browser/app.js'];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches
            .open(CACHE)
            .then((cache) => cache.addAll(SHELL))
            .then(() => self.skipWaiting()),
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches
            .keys()
            .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
            .then(() => self.clients.claim()),
    );
});

/** The page and what it is made of. The API is not in here on purpose. */
function isShell(url) {
    return url.pathname === '/' || url.pathname === '/app.css' || url.pathname.startsWith('/js/') || url.pathname.startsWith('/fonts/');
}

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (!isShell(url)) return;

    event.respondWith(
        (async () => {
            try {
                const response = await fetch(request);
                if (response.ok) {
                    const cache = await caches.open(CACHE);
                    await cache.put(request, response.clone());
                }
                return response;
            } catch (error) {
                const cached = await caches.open(CACHE).then((cache) => cache.match(request));
                if (cached) return cached;
                throw error;
            }
        })(),
    );
});
