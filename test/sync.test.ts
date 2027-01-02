import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBatch } from '../src/sync/apply.js';
import { getItem, listConflicts, pullChanges, resolveConflict } from '../src/sync/read.js';
import { count, createItem, freshDb, setField } from './helpers.js';

test('two edits to different fields both land, and nobody is interrupted', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    const created = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty', assignee: 'Nomsa', note: '' })],
    });
    assert.equal(created.results[0]?.status, 'applied');

    // Both phones started from version 1 of the fields they touch.
    const housekeeping = await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'status', 'cleaning', 1)],
    });
    const frontDesk = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [setField(itemId, 'note', 'Guest asked for extra towels', 1)],
    });

    assert.equal(housekeeping.results[0]?.status, 'applied');
    assert.equal(frontDesk.results[0]?.status, 'applied');

    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.value, 'cleaning');
    assert.equal(item?.fields.status?.rev, 2);
    assert.equal(item?.fields.note?.value, 'Guest asked for extra towels');
    assert.equal(item?.fields.note?.rev, 2);
    assert.equal((await listConflicts(db)).length, 0);

    await db.close();
});

test('two edits to the same field: one applies, the other is a visible conflict', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty' })],
    });

    const first = await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'status', 'cleaning', 1)],
    });
    const second = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [setField(itemId, 'status', 'ready', 1)],
    });

    assert.equal(first.results[0]?.status, 'applied');
    const conflict = second.results[0];
    assert.equal(conflict?.status, 'conflict');
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');
    assert.equal(conflict.yours, 'ready');
    assert.equal(conflict.theirs, 'cleaning');
    assert.equal(conflict.theirsRev, 2);
    assert.equal(conflict.theirsActor, 'Nomsa');

    // Nothing was overwritten: the winner is still on the record.
    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.value, 'cleaning');
    assert.equal(item?.fields.status?.rev, 2);

    // And the losing value is kept, with both sides, for a person to decide.
    const open = await listConflicts(db);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.mine, 'ready');
    assert.equal(open[0]?.theirs, 'cleaning');
    assert.equal(open[0]?.currentRev, 2);

    await db.close();
});

test('a replayed operation is applied once and returns the same result', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty' })],
    });

    const op = setField(itemId, 'status', 'cleaning', 1);
    const before = await count(db, 'change');

    const first = await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [op] });
    const afterFirst = await count(db, 'change');
    const retry = await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [op] });
    const afterRetry = await count(db, 'change');

    assert.deepEqual(retry.results, first.results);
    assert.equal(afterFirst, before + 1);
    assert.equal(afterRetry, afterFirst);

    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.rev, 2);

    await db.close();
});

test('an illegal status change is rejected and changes nothing', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty' })],
    });

    const result = await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'status', 'inspected', 1)],
    });

    assert.equal(result.results[0]?.status, 'rejected');
    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.value, 'dirty');
    assert.equal(item?.fields.status?.rev, 1);

    await db.close();
});

test('resolving a conflict with my value writes it and closes the conflict', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty' })],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'status', 'cleaning', 1)],
    });
    const conflicted = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [setField(itemId, 'status', 'ready', 1)],
    });
    const conflict = conflicted.results[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');

    const outcome = await resolveConflict(db, {
        conflictId: conflict.conflictId,
        resolution: 'mine',
        actor: 'Front desk',
        deviceId: 'phone-front-desk',
        session: 'shared',
    });
    assert.equal(outcome.status, 'resolved');

    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.value, 'ready');
    assert.equal(item?.fields.status?.rev, 3);
    const settled = (await pullChanges(db, 0)).changes.filter((change) => change.field === 'status').at(-1);
    assert.equal(settled?.reason, 'took');
    assert.equal((await listConflicts(db)).length, 0);

    await db.close();
});

test('a resolution is refused if the field moved again after the conflict', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty' })],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'status', 'cleaning', 1)],
    });
    const conflicted = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [setField(itemId, 'status', 'ready', 1)],
    });
    const conflict = conflicted.results[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');

    // Someone moves the field again before the conflict is resolved.
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'status', 'ready', 2)],
    });

    const outcome = await resolveConflict(db, {
        conflictId: conflict.conflictId,
        resolution: 'mine',
        actor: 'Front desk',
        deviceId: 'phone-front-desk',
        session: 'shared',
    });
    assert.equal(outcome.status, 'moved');
    assert.equal((await listConflicts(db)).length, 1);

    await db.close();
});

test('a decision carries the room it is about and the day that room belongs to', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty' })],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'status', 'cleaning', 1)],
    });
    const conflicted = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [setField(itemId, 'status', 'ready', 1)],
    });
    assert.equal(conflicted.results[0]?.status, 'conflict');

    // The board asks for three days of rooms and shows every open decision. Without
    // these two, a decision about a room outside that window would arrive with no
    // name on it and could not be shown at all.
    const [open] = await listConflicts(db);
    assert.equal(open?.room, 'Room 4');
    assert.equal(open?.serviceDate, '2026-12-21');

    await db.close();
});

test('keeping what the server holds is a change the other phone hears about', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty' })],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'status', 'cleaning', 1)],
    });
    const conflicted = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [setField(itemId, 'status', 'ready', 1)],
    });
    const conflict = conflicted.results[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');

    const before = await pullChanges(db, 0);
    const outcome = await resolveConflict(db, {
        conflictId: conflict.conflictId,
        resolution: 'theirs',
        actor: 'Front desk',
        deviceId: 'board',
        session: 'shared',
    });
    assert.equal(outcome.status, 'resolved');

    // Thabo's phone wrote "ready" and the room kept "cleaning". Without a change
    // saying so, his phone goes on showing "ready" and the two screens disagree
    // about a room nobody has touched since.
    const after = await pullChanges(db, before.cursor);
    const told = after.changes.filter((change) => change.itemId === itemId && change.field === 'status');
    assert.equal(told.length, 1, 'one change tells the phones what the room holds');
    assert.equal(told[0]?.value, 'cleaning');
    assert.equal(told[0]?.actor, 'Front desk');
    assert.equal(told[0]?.reason, 'kept', 'the record says the desk settled it, not that they wrote it');

    await db.close();
});
