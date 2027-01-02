import assert from 'node:assert/strict';
import test from 'node:test';
import { seedDemo } from '../src/demo/seed.js';
import { startServer } from '../src/server.js';
import { applyBatch } from '../src/sync/apply.js';
import type { DeleteOp, RestoreOp } from '../src/sync/protocol.js';
import { getItem, listConflicts, listItems, pullChanges, resolveConflict } from '../src/sync/read.js';
import { bootstrap, device, openConflicts, pull, resolve } from './devices.js';
import { count, createItem, freshDb, setField } from './helpers.js';

const ROOM_4 = '11111111-1111-4111-8111-111111111104';

function deleteOp(itemId: string, base: DeleteOp['base']): DeleteOp {
    return { type: 'delete', opId: crypto.randomUUID(), itemId, base, clientTs: '2026-12-20T06:05:00.000Z' };
}

function restoreOp(itemId: string): RestoreOp {
    return { type: 'restore', opId: crypto.randomUUID(), itemId, clientTs: '2026-12-20T06:20:00.000Z' };
}

test('removing a room takes it out of the list and leaves one tombstone for the other phones', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [createItem(itemId, { status: 'dirty', assignee: null, note: '' })],
    });

    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(itemId, { status: 1, assignee: 1, note: 1 })],
    });
    assert.equal(removed.results[0]?.status, 'deleted');

    assert.deepEqual(await listItems(db), [], 'the room is gone from the list');
    assert.equal(await getItem(db, itemId), null, 'and from a direct read');
    assert.equal(await count(db, 'work_item'), 1, 'the row stays, marked, so a phone that was away can still learn');

    const pulled = await pullChanges(db, 0);
    const tombstone = pulled.changes.filter((change) => change.field === 'record');
    assert.equal(tombstone.length, 1);
    const value = tombstone[0]?.value as { deleted?: boolean; room?: string; serviceDate?: string };
    assert.deepEqual(value.deleted, true);
    assert.equal(value.room, 'Room 4', 'the tombstone carries the name, so a report can still say which room went');
    assert.equal(value.serviceDate, '2026-12-21', 'and the day, so a phone puts the way back under that day and not another');

    await db.close();
});

test('a delete that would throw away a change made after it is held, not taken', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [createItem(itemId, { status: 'dirty', note: '' })],
    });
    // Nomsa writes a note while the other phone still sees version 1.
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'note', 'Bathroom floor still wet.', 1)],
    });

    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(itemId, { status: 1, note: 1 })],
    });
    assert.equal(removed.results[0]?.status, 'conflict');

    const item = await getItem(db, itemId);
    assert.equal(item?.fields.note?.value, 'Bathroom floor still wet.', 'nothing was thrown away');
    const conflicts = await listConflicts(db);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.field, 'record');
    const theirs = conflicts[0]?.theirs as { changed: { field: string; actor: string }[] };
    assert.deepEqual(theirs.changed.map((entry) => [entry.field, entry.actor]), [['note', 'Nomsa']]);

    await db.close();
});

test('removing anyway takes the room and closes every decision that was open on it', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [createItem(itemId, { status: 'dirty', note: '' })],
    });
    // A field decision and a delete decision can be open at the same time.
    await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [setField(itemId, 'note', 'Mine', 1)] });
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [setField(itemId, 'note', 'Yours', 1)] });
    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(itemId, { status: 1, note: 1 })],
    });
    const conflictId = (removed.results[0] as { conflictId: string }).conflictId;
    assert.equal((await listConflicts(db)).length, 2);

    const decided = await resolveConflict(db, {
        conflictId,
        resolution: 'mine',
        actor: 'Thabo',
        deviceId: 'phone-front-desk',
        session: 'shared',
    });
    assert.equal(decided.status, 'resolved');
    assert.equal(await getItem(db, itemId), null);
    assert.deepEqual(await listConflicts(db), [], 'the room is gone, so nothing is left waiting on it');
    assert.equal(await count(db, 'conflict'), 2);

    await db.close();
});

test('keeping the room closes the delete and leaves the room alone', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [createItem(itemId, { status: 'dirty' })] });
    await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [setField(itemId, 'status', 'cleaning', 1)] });
    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(itemId, { status: 1 })],
    });
    const conflictId = (removed.results[0] as { conflictId: string }).conflictId;

    const decided = await resolveConflict(db, { conflictId, resolution: 'theirs', actor: 'Thabo', deviceId: 'phone-front-desk', session: 'shared' });
    assert.equal(decided.status, 'resolved');
    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.value, 'cleaning');
    assert.deepEqual(await listConflicts(db), []);

    await db.close();
});

test('the decision is refused when the room moved again after the card was drawn', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [createItem(itemId, { status: 'dirty', note: '' })] });
    await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [setField(itemId, 'note', 'Wet floor', 1)] });
    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(itemId, { status: 1, note: 1 })],
    });
    const conflictId = (removed.results[0] as { conflictId: string }).conflictId;

    // The room moves again while the card is on screen.
    await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [setField(itemId, 'note', 'Wet floor, towels out', 2)] });
    const decided = await resolveConflict(db, { conflictId, resolution: 'mine', actor: 'Thabo', deviceId: 'phone-front-desk', session: 'shared' });
    assert.equal(decided.status, 'moved');
    assert.notEqual(await getItem(db, itemId), null, 'the room is still there');

    // The card was refreshed, so the same decision now goes through.
    const again = await resolveConflict(db, { conflictId, resolution: 'mine', actor: 'Thabo', deviceId: 'phone-front-desk', session: 'shared' });
    assert.equal(again.status, 'resolved');
    assert.equal(await getItem(db, itemId), null);

    // A removal decided at the desk leaves the same tombstone a phone leaves,
    // day included, so the phone that lost the room has the way back.
    const tombstones = (await pullChanges(db, 0)).changes.filter(
        (change) => change.field === 'record' && (change.value as { deleted?: boolean } | null)?.deleted === true,
    );
    assert.equal(tombstones.length, 1);
    assert.equal((tombstones[0]?.value as { serviceDate?: string }).serviceDate, '2026-12-21');

    await db.close();
});

test('removing the same room twice is not an error and writes one tombstone', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [createItem(itemId, { status: 'dirty' })] });
    const first = await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [deleteOp(itemId, { status: 1 })] });
    const second = await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [deleteOp(itemId, { status: 1 })] });
    assert.equal(first.results[0]?.status, 'deleted');
    assert.equal(second.results[0]?.status, 'deleted');
    const tombstones = (await pullChanges(db, 0)).changes.filter((change) => change.field === 'record');
    assert.equal(tombstones.length, 1);

    await db.close();
});

test('a write to a room that has been removed is refused, not applied to a tombstone', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [createItem(itemId, { status: 'dirty', note: '' })] });
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [deleteOp(itemId, { status: 1, note: 1 })] });

    const late = await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [setField(itemId, 'note', 'Late note', 1)] });
    assert.equal(late.results[0]?.status, 'rejected');
    assert.match((late.results[0] as { reason: string }).reason, /removed/);
    assert.equal(await getItem(db, itemId), null);

    await db.close();
});

test('removing a room the server has never seen is refused', async () => {
    const db = await freshDb();
    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(crypto.randomUUID(), { status: 1 })],
    });
    assert.equal(removed.results[0]?.status, 'rejected');
    assert.match((removed.results[0] as { reason: string }).reason, /unknown item/);
    await db.close();
});

test('the room disappears from the other phone, and a delete against an edit comes back to a person', async (t) => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const housekeeping = device(server.url, 'phone-housekeeping', 'Nomsa');
    const frontDesk = device(server.url, 'phone-front-desk', 'Thabo');
    await bootstrap(server.url, housekeeping);
    await bootstrap(server.url, frontDesk);
    assert.notEqual(housekeeping.local.get(ROOM_4), undefined);

    // Housekeeping removes Room 6 while the front desk is offline.
    const room6 = '11111111-1111-4111-8111-111111111106';
    frontDesk.offline = true;
    await housekeeping.outbox.remove(room6);
    const flushed = await housekeeping.outbox.flush(housekeeping.cursor);
    housekeeping.cursor = flushed.cursor;
    assert.equal(flushed.removed.length, 1);
    assert.equal(housekeeping.local.get(room6), undefined, 'gone from the phone that removed it');

    // The front desk comes back and pulls: the room goes from its copy too.
    frontDesk.offline = false;
    await pull(server.url, frontDesk);
    assert.equal(frontDesk.local.get(room6), undefined, 'gone from the phone that was away');

    // A delete against a room somebody else edited is held, and the decision sticks.
    frontDesk.offline = true;
    housekeeping.offline = false;
    await housekeeping.outbox.set(ROOM_4, 'note', 'Carpet shampooed, still drying.');
    await housekeeping.outbox.flush(housekeeping.cursor);
    await frontDesk.outbox.remove(ROOM_4);
    frontDesk.offline = false;
    const conflicted = await frontDesk.outbox.flush(frontDesk.cursor);
    frontDesk.cursor = conflicted.cursor;
    assert.equal(conflicted.conflicts.length, 1);
    assert.notEqual(frontDesk.local.get(ROOM_4), undefined, 'the room stays until a person decides');

    const open = await openConflicts(server.url);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.field, 'record');
    const kept = await resolve(server.url, open[0]!.id, 'theirs', 'Thabo', 'phone-front-desk');
    assert.equal(kept.status, 200);
    await pull(server.url, housekeeping);
    assert.notEqual(housekeeping.local.get(ROOM_4), undefined, 'and it stays on the other phone too');
    assert.equal(housekeeping.local.get(ROOM_4)?.fields.note?.value, 'Carpet shampooed, still drying.');
});

test('a removed room comes back as it was, with its notes and its history', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [createItem(itemId, { status: 'dirty', assignee: 'Nomsa', note: '' })],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [setField(itemId, 'note', 'Guest left a bag in the wardrobe.', 1)],
    });
    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(itemId, { status: 1, assignee: 1, note: 2 })],
    });
    assert.equal(removed.results[0]?.status, 'deleted');
    assert.deepEqual(await listItems(db), []);

    const op = restoreOp(itemId);
    const putBack = await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [op] });
    assert.equal(putBack.results[0]?.status, 'restored');

    const items = await listItems(db);
    assert.equal(items.length, 1, 'the room is on the list again');
    const item = await getItem(db, itemId);
    assert.equal(item?.room, 'Room 4');
    assert.equal(item?.fields.note?.value, 'Guest left a bag in the wardrobe.', 'the note came back with it');
    assert.equal(item?.fields.note?.rev, 2, 'and the version, so a phone still holding it does not see a conflict');

    const record = putBack.changes.filter((change) => change.field === 'record');
    const back = record.filter((change) => (change.value as { deleted?: boolean }).deleted === false);
    assert.equal(back.length, 1, 'one change tells every phone the room is back');
    assert.equal(back[0]?.actor, 'Thabo');
    assert.equal(record.length, 2, 'a phone that was away sees the removal and then the restore, in that order');

    // The same restore again, as if the response had been lost: nothing changes.
    const replay = await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [op] });
    assert.equal(replay.results[0]?.status, 'restored');
    assert.equal(replay.results[0]?.seq, putBack.results[0]?.seq, 'the replay returns the result the first send stored');
    assert.equal((await pullChanges(db, 0)).changes.filter((change) => change.field === 'record').length, 2);

    await db.close();
});

test('putting back a room nobody removed changes nothing and says so', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [createItem(itemId, { status: 'dirty' })],
    });

    const result = await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [restoreOp(itemId)] });
    assert.equal(result.results[0]?.status, 'restored');
    assert.equal(result.results[0]?.seq, 0);
    assert.equal((await listItems(db)).length, 1);
    assert.equal((await pullChanges(db, 0)).changes.filter((change) => change.field === 'record').length, 0);

    await db.close();
});

test('a restore for a room the server has never heard of is refused', async () => {
    const db = await freshDb();
    const result = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [restoreOp(crypto.randomUUID())],
    });
    assert.equal(result.results[0]?.status, 'rejected');
    assert.equal((result.results[0] as { reason: string }).reason, 'unknown item');

    await db.close();
});

test('a room removed and put back is one room, not two on the day', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [createItem(itemId, { status: 'dirty' })],
    });
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [deleteOp(itemId, { status: 1 })] });
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [restoreOp(itemId)] });

    // The phone that was away never saw the removal, and adds Room 4 again.
    const again = await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [createItem(crypto.randomUUID(), { status: 'dirty' })],
    });
    assert.equal(again.results[0]?.status, 'rejected', 'the room is live again, so a second one is refused');
    assert.equal((await listItems(db)).length, 1);

    await db.close();
});

test('a removal that only raced this phone\'s own later write is taken, not held', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [createItem(itemId, { status: 'dirty', note: '' })] });
    // The phone wrote again and the answer had not come back when the removal was queued.
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [setField(itemId, 'note', 'Wet floor', 1)] });
    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(itemId, { status: 1, note: 1 })],
    });
    assert.equal(removed.results[0]?.status, 'deleted', 'one phone cannot disagree with itself');
    assert.equal(await getItem(db, itemId), null);

    await db.close();
});

test('a removal that raced another phone\'s write is still a decision', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [createItem(itemId, { status: 'dirty', note: '' })] });
    await applyBatch(db, { deviceId: 'phone-housekeeping', actor: 'Nomsa', ops: [setField(itemId, 'note', 'Wet floor', 1)] });
    const removed = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [deleteOp(itemId, { status: 1, note: 1 })],
    });
    assert.equal(removed.results[0]?.status, 'conflict', 'the other phone\'s note is still somebody\'s work');
    assert.notEqual(await getItem(db, itemId), null);

    await db.close();
});

test('a write that only raced its own phone is applied on top instead of becoming a decision', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [createItem(itemId, { status: 'dirty', note: '' })] });
    await applyBatch(db, { deviceId: 'phone-front-desk', actor: 'Thabo', ops: [setField(itemId, 'note', 'Wet floor', 1)] });
    const second = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [setField(itemId, 'note', 'Wet floor, towels out', 1)],
    });
    assert.equal(second.results[0]?.status, 'applied');
    const item = await getItem(db, itemId);
    assert.equal(item?.fields.note?.value, 'Wet floor, towels out');
    assert.equal(item?.fields.note?.rev, 3, 'the second write is the third version of the note');

    await db.close();
});
