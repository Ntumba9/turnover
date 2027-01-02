/**
 * The app itself, and the queue, kept on the phone.
 *
 * Two jobs. The first: a housekeeper in a corridor with no signal can reload the
 * page or unlock the phone and open it again, and the app has to come up. The
 * rooms are already on the device; the code that draws them came from the network
 * on every load until this file existed.
 *
 * The second: a note written with no signal should not wait for somebody to open
 * the app again. When the browser gets a connection back it wakes this file, which
 * sends whatever is queued for every phone on this device. The app is not running
 * at that point and does not need to be.
 *
 * Nothing under the API is cached here. The rooms have their own copy in
 * IndexedDB, and a second, staler one in the cache would be a lie.
 */

import { Outbox } from '/js/outbox/outbox.js';
import { PhotoQueue } from '/js/outbox/photos.js';
import { DeviceDb, IdbLocalStore, IdbLog, IdbOutboxStore, IdbPhotoStore } from '/js/browser/idb.js';

const CACHE = 'turnover-shell-1';
const SHELL = ['/', '/app.css', '/js/browser/app.js'];
const FLUSH_TAG = 'turnover-flush';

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

/** The headers every call to this server needs, including which demo rooms are this browser's. */
function headersFor(visitor) {
    const headers = { 'content-type': 'application/json' };
    if (typeof visitor === 'string' && visitor !== '') headers['x-demo-session'] = visitor;
    return headers;
}

async function post(path, body, visitor) {
    const response = await fetch(path, { method: 'POST', headers: headersFor(visitor), body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return response.json();
}

/**
 * One phone's queue, sent without the app being open. The local copy is loaded
 * first: the engine reconciles the server's answer against it, and an empty copy
 * would throw away the rooms this phone holds.
 */
async function flushOne(name) {
    const db = await DeviceDb.open(name);
    const who = await db.get('meta', 'device');
    if (!who || typeof who.id !== 'string') return null;
    const visitor = await db.get('meta', 'visitor');
    const client = { sync: (request) => post('/sync', request, visitor) };

    const local = new IdbLocalStore(db);
    await local.hydrate();
    const outbox = new Outbox(new IdbOutboxStore(db), client, { deviceId: who.id, actor: who.actor }, local);
    const cursor = (await db.get('meta', 'cursor')) ?? 0;
    const pending = await outbox.pending();
    let sent = 0;
    if (pending.length > 0) {
        const report = await outbox.flush(cursor);
        await db.put('meta', report.cursor, 'cursor');
        sent = pending.length;
        // The server saying no is the one answer this file used to drop on the floor.
        // The app reads the same log when it next opens, so a refusal that happened
        // with nobody looking is still said out loud, with the reason.
        if (report.rejected.length > 0) {
            const log = new IdbLog(db);
            const byOp = new Map(pending.map((op) => [op.opId, op]));
            for (const refused of report.rejected) {
                const op = byOp.get(refused.opId);
                const held = op && 'itemId' in op ? local.get(op.itemId) : undefined;
                await log.append({
                    at: new Date().toISOString(),
                    kind: 'rejected',
                    room: held?.room ?? 'A room',
                    field: op?.type === 'set' ? op.field : 'record',
                    value: '',
                    opId: refused.opId,
                    detail: refused.reason,
                });
            }
        }
    }

    const photos = new PhotoQueue(new IdbPhotoStore(db), { upload: (payload) => post('/photos', payload, visitor) }, {
        deviceId: who.id,
        actor: who.actor,
    });
    const pictures = await photos.drain();
    return { device: who.id, sent, pictures: pictures.uploaded.length };
}

async function flushEverything() {
    const results = [];
    const databases = await indexedDB.databases();
    for (const info of databases) {
        if (!info.name || !info.name.startsWith('turnover-')) continue;
        try {
            const result = await flushOne(info.name);
            if (result) results.push(result);
        } catch {
            // Nothing is lost: the operation stays queued and the next wake tries again.
        }
    }
    const clientList = await self.clients.matchAll({ includeUncontrolled: true });
    for (const client of clientList) client.postMessage({ type: 'turnover:flushed', results });
    return results;
}

self.addEventListener('sync', (event) => {
    if (event.tag !== FLUSH_TAG) return;
    event.waitUntil(flushEverything());
});

// A browser that will not do background sync can still ask, when the app is open.
self.addEventListener('message', (event) => {
    if (event.data?.type !== 'turnover:flush') return;
    event.waitUntil(flushEverything());
});
