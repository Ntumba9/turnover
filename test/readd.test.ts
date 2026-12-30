import assert from 'node:assert/strict';
import test from 'node:test';
import { startServer } from '../src/server.js';
import { applyBatch } from '../src/sync/apply.js';
import { freshDb } from './helpers.js';

test('a room put back the same day keeps one record', async (t) => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const first = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId: first,
                kind: 'housekeeping',
                room: 'Room 9',
                serviceDate: '2026-12-30',
                fields: { status: 'dirty', note: 'Guest left early.' },
            },
        ],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId: first, field: 'status', value: 'cleaning', baseRev: 1 }],
    });
    const before = await fetch(`${server.url}/items/${first}`);
    const beforeBody = (await before.json()) as { item: { fields: Record<string, { rev: number }> } };
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [
            {
                type: 'delete',
                opId: crypto.randomUUID(),
                itemId: first,
                base: Object.fromEntries(Object.entries(beforeBody.item.fields).map(([field, value]) => [field, value.rev])),
            },
        ],
    });

    // The same room, put back by the same phone, which sends a fresh id for it.
    const second = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId: second,
                kind: 'housekeeping',
                room: 'Room 9',
                serviceDate: '2026-12-30',
                fields: { status: 'dirty' },
            },
        ],
    });

    const response = await fetch(`${server.url}/items/${second}/history?limit=50`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { history: { field: string; actor: string; value: unknown }[] };
    const fields = body.history.map((entry) => entry.field);
    assert.ok(fields.includes('record'), 'the removal is in the record of the room that came back');
    assert.ok(
        body.history.some((entry) => entry.field === 'status' && entry.value === 'cleaning'),
        'the work done before the room was removed is still there',
    );
    assert.ok(
        body.history.some((entry) => entry.field === 'note' && entry.actor === 'Thabo'),
        'and the note from the first incarnation',
    );

    // A different kind of work on the same room number is a different record.
    const ticket = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId: ticket,
                kind: 'maintenance',
                room: 'Room 9',
                serviceDate: '2026-12-30',
                fields: { status: 'open' },
            },
        ],
    });
    const ticketHistory = await fetch(`${server.url}/items/${ticket}/history?limit=50`);
    const ticketBody = (await ticketHistory.json()) as { history: { field: string }[] };
    assert.ok(
        ticketBody.history.every((entry) => entry.field !== 'record'),
        'a maintenance ticket does not inherit the room being removed',
    );
});
