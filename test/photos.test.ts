import assert from 'node:assert/strict';
import { sweepOrphanPhotos } from '../src/sync/photos.js';
import test from 'node:test';
import { startServer } from '../src/server.js';
import { applyBatch } from '../src/sync/apply.js';
import { getItem } from '../src/sync/read.js';
import { PhotoQueue, type PendingPhoto, type PhotoStore } from '../src/outbox/photos.js';
import { createItem, freshDb } from './helpers.js';

const JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJQA/9k=',
    'base64',
);

async function withServer(run: (url: string, db: Awaited<ReturnType<typeof freshDb>>) => Promise<void>): Promise<void> {
    const db = await freshDb();
    const server = await startServer(db, 0);
    try {
        await run(server.url, db);
    } finally {
        await server.close();
        await db.close();
    }
}

async function makeTicket(db: Awaited<ReturnType<typeof freshDb>>): Promise<string> {
    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId,
                kind: 'maintenance',
                room: 'Room 4',
                serviceDate: '2026-12-29',
                fields: { status: 'open', note: 'Air conditioner rattles.', photo: null },
            },
        ],
    });
    return itemId;
}

const upload = (url: string, body: Record<string, unknown>) =>
    fetch(`${url}/photos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('a picture is stored once and comes back as bytes with its type', async () => {
    await withServer(async (url, db) => {
        const itemId = await makeTicket(db);
        const photoId = crypto.randomUUID();
        const saved = await upload(url, {
            photoId,
            itemId,
            actor: 'Thabo',
            deviceId: 'phone-front-desk',
            mime: 'image/jpeg',
            width: 1,
            height: 1,
            data: JPEG.toString('base64'),
        });
        assert.equal(saved.status, 200);
        const body = (await saved.json()) as { photoId: string; url: string; duplicate: boolean };
        assert.equal(body.photoId, photoId);
        assert.equal(body.url, `/photos/${photoId}`);
        assert.equal(body.duplicate, false);

        const picture = await fetch(`${url}/photos/${photoId}`);
        assert.equal(picture.status, 200);
        assert.equal(picture.headers.get('content-type'), 'image/jpeg');
        const bytes = Buffer.from(await picture.arrayBuffer());
        assert.deepEqual(bytes, JPEG);
    });
});

test('sending the same picture twice stores one copy and says so', async () => {
    await withServer(async (url, db) => {
        const itemId = await makeTicket(db);
        const photoId = crypto.randomUUID();
        const payload = {
            photoId,
            itemId,
            actor: 'Thabo',
            deviceId: 'phone-front-desk',
            mime: 'image/jpeg',
            width: 1,
            height: 1,
            data: JPEG.toString('base64'),
        };
        await upload(url, payload);
        const again = await upload(url, payload);
        const body = (await again.json()) as { duplicate: boolean };
        assert.equal(body.duplicate, true);
        const rows = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM photo WHERE id = $1', [photoId]);
        assert.equal(rows.rows[0]?.n, '1');
    });
});

test('a picture over the cap is refused before it is stored', async () => {
    await withServer(async (url, db) => {
        const itemId = await makeTicket(db);
        const big = Buffer.alloc(700 * 1024, 7);
        const refused = await upload(url, {
            photoId: crypto.randomUUID(),
            itemId,
            actor: 'Thabo',
            deviceId: 'phone-front-desk',
            mime: 'image/jpeg',
            width: 100,
            height: 100,
            data: big.toString('base64'),
        });
        assert.equal(refused.status, 413);
        const rows = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM photo');
        assert.equal(rows.rows[0]?.n, '0');
    });
});

test('only a jpeg or png on a room that exists is accepted', async () => {
    await withServer(async (url, db) => {
        const itemId = await makeTicket(db);
        const base = { photoId: crypto.randomUUID(), itemId, actor: 'Thabo', deviceId: 'phone-front-desk', width: 1, height: 1, data: JPEG.toString('base64') };
        assert.equal((await upload(url, { ...base, mime: 'image/gif' })).status, 400);
        assert.equal((await upload(url, { ...base, photoId: crypto.randomUUID(), itemId: crypto.randomUUID(), mime: 'image/jpeg' })).status, 404);
        assert.equal((await fetch(`${url}/photos/${crypto.randomUUID()}`)).status, 404);
    });
});

test('a room carries a picture id whatever kind it is, and priority stays a maintenance idea', async () => {
    await withServer(async (_url, db) => {
        const itemId = await makeTicket(db);
        const photoId = crypto.randomUUID();
        const set = await applyBatch(db, {
            deviceId: 'phone-front-desk',
            actor: 'Thabo',
            ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'photo', value: photoId, baseRev: 1 }],
        });
        assert.equal(set.results[0]?.status, 'applied');

        const housekeeping = crypto.randomUUID();
        await applyBatch(db, {
            deviceId: 'phone-housekeeping',
            actor: 'Nomsa',
            ops: [
                {
                    type: 'create',
                    opId: crypto.randomUUID(),
                    itemId: housekeeping,
                    kind: 'housekeeping',
                    room: 'Room 2',
                    serviceDate: '2026-12-29',
                    fields: { status: 'dirty' },
                },
            ],
        });
        // The housekeeper is the one standing in front of the stain, so the picture
        // goes on the room itself, not only on a ticket somebody else raises.
        const onRoom = await applyBatch(db, {
            deviceId: 'phone-housekeeping',
            actor: 'Nomsa',
            ops: [{ type: 'set', opId: crypto.randomUUID(), itemId: housekeeping, field: 'photo', value: photoId, baseRev: 0 }],
        });
        assert.equal(onRoom.results[0]?.status, 'applied');
        assert.equal((await getItem(db, housekeeping))?.fields.photo?.value, photoId);

        const off = await applyBatch(db, {
            deviceId: 'phone-housekeeping',
            actor: 'Nomsa',
            ops: [{ type: 'set', opId: crypto.randomUUID(), itemId: housekeeping, field: 'photo', value: null, baseRev: 1 }],
        });
        assert.equal(off.results[0]?.status, 'applied', 'and it can come off again');
        assert.equal((await getItem(db, housekeeping))?.fields.photo?.value, null);

        const refused = await applyBatch(db, {
            deviceId: 'phone-housekeeping',
            actor: 'Nomsa',
            ops: [{ type: 'set', opId: crypto.randomUUID(), itemId: housekeeping, field: 'priority', value: 'urgent', baseRev: 0 }],
        });
        assert.equal(refused.results[0]?.status, 'rejected');
        assert.match((refused.results[0] as { reason: string }).reason, /no priority field/);
    });
});

test('the queue uploads a picture once and keeps one that fails for the next try', async () => {
    const store = new Map<string, PendingPhoto>();
    const photoStore: PhotoStore = {
        all: async () => [...store.values()],
        save: async (photo) => void store.set(photo.id, photo),
        remove: async (id) => void store.delete(id),
    };
    const uploaded: string[] = [];
    let failNext = false;
    const queue = new PhotoQueue(photoStore, {
        upload: async (payload) => {
            assert.equal(payload.actor, 'Thabo', 'a picture carries who sent it');
            if (failNext) throw new Error('no signal');
            uploaded.push(payload.photoId);
            return { photoId: payload.photoId, url: `/photos/${payload.photoId}`, duplicate: false };
        },
    }, { deviceId: 'phone-front-desk', actor: 'Thabo' });

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
    await queue.queue({ id: 'p1', itemId: 'i1', mime: 'image/jpeg', width: 10, height: 10, blob });

    failNext = true;
    const first = await queue.drain();
    assert.equal(first.uploaded.length, 0);
    assert.equal(first.waiting, 1);
    assert.equal((await queue.pending()).length, 1, 'a picture that could not be sent stays queued');

    failNext = false;
    const second = await queue.drain();
    assert.deepEqual(second.uploaded, ['p1']);
    assert.equal((await queue.pending()).length, 0);
    assert.deepEqual(uploaded, ['p1'], 'the server saw it once');
});

test('a picture the server refuses comes off the queue instead of being retried for ever', async () => {
    const store = new Map<string, PendingPhoto>();
    const photoStore: PhotoStore = {
        all: async () => [...store.values()],
        save: async (photo) => void store.set(photo.id, photo),
        remove: async (id) => void store.delete(id),
    };
    class Refusal extends Error {
        constructor(readonly status: number, message: string) {
            super(message);
        }
    }
    let answer: 'refuse' | 'later' | 'ok' = 'refuse';
    const queue = new PhotoQueue(photoStore, {
        upload: async (payload) => {
            if (answer === 'refuse') throw new Refusal(413, 'a photo must be 640 KB or smaller');
            if (answer === 'later') throw new Refusal(429, 'too many pictures for now');
            return { photoId: payload.photoId, url: `/photos/${payload.photoId}`, duplicate: false };
        },
    }, { deviceId: 'phone-front-desk', actor: 'Thabo' });

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
    await queue.queue({ id: 'p1', itemId: 'i1', mime: 'image/jpeg', width: 10, height: 10, blob });

    const refused = await queue.drain();
    assert.equal(refused.refused.length, 1);
    assert.match(refused.refused[0]?.reason ?? '', /640 KB/);
    assert.equal(refused.waiting, 0);
    assert.equal((await queue.pending()).length, 0, 'a refused picture does not sit in the queue for ever');

    // "Not now" is not a refusal: the same picture is tried again.
    await queue.queue({ id: 'p2', itemId: 'i1', mime: 'image/jpeg', width: 10, height: 10, blob });
    answer = 'later';
    const later = await queue.drain();
    assert.equal(later.refused.length, 0);
    assert.equal(later.waiting, 1);
    assert.equal((await queue.pending()).length, 1, 'the server asking for it later keeps it queued');

    answer = 'ok';
    const sent = await queue.drain();
    assert.deepEqual(sent.uploaded, ['p2']);
    assert.equal((await queue.pending()).length, 0);
});

test('a picture nothing points at is swept, and one the record mentions is kept', async (t) => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty' })],
    });

    const send = async (photoId: string): Promise<void> => {
        const response = await upload(server.url, { photoId, itemId, mime: 'image/jpeg', width: 4, height: 4, data: JPEG.toString('base64'), actor: 'Nomsa', deviceId: 'phone-housekeeping' });
        assert.equal(response.status, 200);
    };

    const orphan = crypto.randomUUID();
    const shown = crypto.randomUUID();
    const mentioned = crypto.randomUUID();
    await send(orphan);
    await send(shown);
    await send(mentioned);

    // One is pointed at by the room, one only by the record of it being added, and
    // one by nothing at all: a phone that died between the upload and the field.
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'photo', value: shown, baseRev: 0 }],
    });
    await db.query(
        `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id)
         VALUES ($1, 'photo', $2::jsonb, 1, 'Nomsa', 'phone-housekeeping', $3, 'shared')`,
        [itemId, JSON.stringify(mentioned), crypto.randomUUID()],
    );
    // Everything is two days old, so age is not what decides it.
    await db.query("UPDATE photo SET created_at = now() - interval '2 days'");

    const swept = await sweepOrphanPhotos(db);
    assert.equal(swept, 1, 'only the picture nobody points at goes');

    const left = await db.query<{ id: string }>('SELECT id FROM photo ORDER BY id');
    assert.deepEqual(
        left.rows.map((row) => row.id).sort(),
        [shown, mentioned].sort(),
        'the picture on the room and the one the record mentions are both kept',
    );
});
