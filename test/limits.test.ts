import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_PHOTO_BYTES_PER_SESSION, MAX_PHOTOS_PER_SESSION, MAX_ROOMS_PER_SESSION } from '../src/domain/limits.js';
import { handleRequest } from '../src/http/router.js';
import { startServer } from '../src/server.js';
import { applyBatch } from '../src/sync/apply.js';
import { freshDb } from './helpers.js';

const JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJQA/9k=',
    'base64',
);

async function fill(db: Awaited<ReturnType<typeof freshDb>>, session: string, rooms: number): Promise<void> {
    await db.query(
        `INSERT INTO work_item (id, session_id, kind, room, service_date)
         SELECT gen_random_uuid(), $1, 'housekeeping', 'Room ' || n, DATE '2027-01-01'
         FROM generate_series(1, $2) AS n`,
        [session, rooms],
    );
}

test('a set of rooms stops at its ceiling instead of growing without end', async () => {
    const db = await freshDb();
    await fill(db, 'shared', MAX_ROOMS_PER_SESSION);

    const result = await applyBatch(db, {
        deviceId: 'phone-a',
        actor: 'Nomsa',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId: crypto.randomUUID(),
                kind: 'housekeeping',
                room: 'Room 500',
                serviceDate: '2027-01-01',
                fields: { status: 'dirty' },
            },
        ],
    });
    assert.equal(result.results[0]?.status, 'rejected');
    assert.match((result.results[0] as { reason: string }).reason, /reached its limit/);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM work_item')).rows[0]?.count, MAX_ROOMS_PER_SESSION);

    await db.close();
});

test('a room removed and put back still counts against the ceiling, so deleting is not a way round it', async () => {
    const db = await freshDb();
    await fill(db, 'shared', MAX_ROOMS_PER_SESSION - 1);
    const itemId = crypto.randomUUID();
    const created = await applyBatch(db, {
        deviceId: 'phone-a',
        actor: 'Nomsa',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId,
                kind: 'housekeeping',
                room: 'Room 500',
                serviceDate: '2027-01-01',
                fields: { status: 'dirty' },
            },
        ],
    });
    assert.equal(created.results[0]?.status, 'applied');
    await applyBatch(db, { deviceId: 'phone-a', actor: 'Nomsa', ops: [{ type: 'delete', opId: crypto.randomUUID(), itemId, base: { status: 1 } }] });

    const again = await applyBatch(db, {
        deviceId: 'phone-a',
        actor: 'Nomsa',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId: crypto.randomUUID(),
                kind: 'housekeeping',
                room: 'Room 501',
                serviceDate: '2027-01-01',
                fields: { status: 'dirty' },
            },
        ],
    });
    assert.equal(again.results[0]?.status, 'rejected', 'the removed room still holds its place in the count');

    await db.close();
});

test('pictures stop at their ceiling too, and a picture cannot be put on another set of rooms', async () => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    try {
        const itemId = crypto.randomUUID();
        await applyBatch(db, {
            deviceId: 'phone-a',
            actor: 'Nomsa',
            ops: [
                {
                    type: 'create',
                    opId: crypto.randomUUID(),
                    itemId,
                    kind: 'housekeeping',
                    room: 'Room 4',
                    serviceDate: '2027-01-01',
                    fields: { status: 'dirty' },
                },
            ],
        });
        await db.query(
            `INSERT INTO photo (id, item_id, mime, width, height, byte_size, bytes, actor, device_id)
             SELECT gen_random_uuid(), $1, 'image/jpeg', 1, 1, 1, '\\x00'::bytea, 'Nomsa', 'phone-a'
             FROM generate_series(1, $2)`,
            [itemId, MAX_PHOTOS_PER_SESSION],
        );

        const over = await fetch(`${server.url}/photos`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                photoId: crypto.randomUUID(),
                itemId,
                mime: 'image/jpeg',
                width: 1,
                height: 1,
                data: JPEG.toString('base64'),
                actor: 'Nomsa',
                deviceId: 'phone-a',
            }),
        });
        assert.equal(over.status, 429);
        assert.match(((await over.json()) as { error: string }).error, /reached its limit/);

        // The same room id, asked for by another set of rooms, is not theirs to write to.
        await assert.rejects(
            () =>
                handleRequest(
                    db,
                    {
                        method: 'POST',
                        path: '/photos',
                        query: new URLSearchParams(),
                        session: 'someone-else',
                        body: {
                            photoId: crypto.randomUUID(),
                            itemId,
                            mime: 'image/jpeg',
                            width: 1,
                            height: 1,
                            data: JPEG.toString('base64'),
                            actor: 'Nomsa',
                            deviceId: 'phone-a',
                        },
                    },
                    { publicDemo: true },
                ),
            /no such item/,
        );
    } finally {
        await server.close();
        await db.close();
    }
});

test('pictures stop at their weight as well as their number', async () => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    try {
        const itemId = crypto.randomUUID();
        await applyBatch(db, {
            deviceId: 'phone-a',
            actor: 'Nomsa',
            ops: [
                {
                    type: 'create',
                    opId: crypto.randomUUID(),
                    itemId,
                    kind: 'housekeeping',
                    room: 'Room 4',
                    serviceDate: '2027-01-01',
                    fields: { status: 'dirty' },
                },
            ],
        });
        // One picture already the weight of the whole allowance.
        await db.query(
            `INSERT INTO photo (id, item_id, mime, width, height, byte_size, bytes, actor, device_id)
             VALUES (gen_random_uuid(), $1, 'image/jpeg', 1, 1, $2, '\\x00'::bytea, 'Nomsa', 'phone-a')`,
            [itemId, MAX_PHOTO_BYTES_PER_SESSION],
        );

        const over = await fetch(`${server.url}/photos`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                photoId: crypto.randomUUID(),
                itemId,
                mime: 'image/jpeg',
                width: 1,
                height: 1,
                data: JPEG.toString('base64'),
                actor: 'Nomsa',
                deviceId: 'phone-a',
            }),
        });
        assert.equal(over.status, 429);
        assert.match(((await over.json()) as { error: string }).error, /MB of pictures/);
    } finally {
        await server.close();
        await db.close();
    }
});
