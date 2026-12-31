import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBatch } from '../src/sync/apply.js';
import { freshDb } from './helpers.js';

const create = (room: string, kind: 'housekeeping' | 'maintenance', serviceDate = '2026-12-30', status = 'dirty') => ({
    deviceId: 'phone-front-desk',
    actor: 'Thabo',
    ops: [
        {
            type: 'create' as const,
            opId: crypto.randomUUID(),
            itemId: crypto.randomUUID(),
            kind,
            room,
            serviceDate,
            fields: { status },
        },
    ],
});

test('two phones cannot put the same room on the list twice', async (t) => {
    const db = await freshDb();
    t.after(async () => {
        await db.close();
    });

    const first = await applyBatch(db, create('Room 7', 'housekeeping'));
    assert.equal(first.results[0]?.status, 'applied');

    // A second phone that never saw the first one adds the same room.
    const second = await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: create('Room 7', 'housekeeping').ops,
    });
    assert.equal(second.results[0]?.status, 'rejected');
    assert.match(String((second.results[0] as { reason?: string }).reason ?? ''), /already on the list/);

    // Case and stray spaces do not make it a different room.
    const spaced = await applyBatch(db, create('  room 7 ', 'housekeeping'));
    assert.equal(spaced.results[0]?.status, 'rejected');
});

test('a room is only a duplicate of its own kind and day', async (t) => {
    const db = await freshDb();
    t.after(async () => {
        await db.close();
    });

    await applyBatch(db, create('Room 8', 'housekeeping'));
    const ticket = await applyBatch(db, create('Room 8', 'maintenance', '2026-12-30', 'open'));
    assert.equal(ticket.results[0]?.status, 'applied', 'a ticket on the same room is a different list entry');

    const tomorrow = await applyBatch(db, create('Room 8', 'housekeeping', '2026-12-31'));
    assert.equal(tomorrow.results[0]?.status, 'applied', "tomorrow's room is its own entry");
});

test('a room removed earlier can be added again', async (t) => {
    const db = await freshDb();
    t.after(async () => {
        await db.close();
    });

    const created = await applyBatch(db, create('Room 9', 'housekeeping'));
    const itemId = created.results[0]?.itemId ?? '';
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [{ type: 'delete', opId: crypto.randomUUID(), itemId, base: { status: 1 } }],
    });

    const again = await applyBatch(db, create('Room 9', 'housekeeping'));
    assert.equal(again.results[0]?.status, 'applied', 'the room that was removed is not in the way');
});
