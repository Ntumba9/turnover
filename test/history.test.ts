import assert from 'node:assert/strict';
import test from 'node:test';
import { startServer } from '../src/server.js';
import { applyBatch } from '../src/sync/apply.js';
import { freshDb } from './helpers.js';

test('a room keeps the record of who changed what, newest first', async (t) => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId,
                kind: 'housekeeping',
                room: 'Room 4',
                serviceDate: '2026-12-29',
                fields: { status: 'dirty', note: '' },
            },
        ],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'status', value: 'cleaning', baseRev: 1 }],
    });

    const response = await fetch(`${server.url}/items/${itemId}/history`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { history: { field: string; value: unknown; actor: string; at: string }[] };
    assert.equal(body.history[0]?.field, 'status');
    assert.equal(body.history[0]?.value, 'cleaning');
    assert.equal(body.history[0]?.actor, 'Nomsa');
    assert.ok(body.history.some((entry) => entry.field === 'note' && entry.actor === 'Thabo'), 'the first write is still in the record');
    assert.match(body.history[0]?.at ?? '', /^\d{4}-\d{2}-\d{2}T/);
});

test('history for a room that is not there is a 404, not an empty list', async (t) => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });
    const response = await fetch(`${server.url}/items/${crypto.randomUUID()}/history`);
    assert.equal(response.status, 404);
});
