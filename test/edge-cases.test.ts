import assert from 'node:assert/strict';
import test from 'node:test';
import { seedDemo } from '../src/demo/seed.js';
import { startServer } from '../src/dev-server.js';
import { bootstrap, device, itemFields, openConflicts, pull, resolve, serverNote, settle } from './devices.js';
import { freshDb } from './helpers.js';

const ROOM_3 = '11111111-1111-4111-8111-111111111103';
const ROOM_4 = '11111111-1111-4111-8111-111111111104';

test('a phone back after a long time: two fields moved under it, one did not', async (t) => {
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

    // The front desk phone goes into a drawer with three edits on it.
    frontDesk.offline = true;
    await frontDesk.outbox.set(ROOM_4, 'status', 'ready');
    await frontDesk.outbox.set(ROOM_4, 'note', 'Guest asked for a late check-out.');
    await frontDesk.outbox.set(ROOM_4, 'assignee', 'Lerato');

    // Meanwhile the corridor phone moves status and note, and leaves the assignee alone.
    await housekeeping.outbox.set(ROOM_4, 'status', 'cleaning');
    await housekeeping.outbox.set(ROOM_4, 'note', 'Bathroom floor still wet.');
    const corridor = await housekeeping.outbox.flush(0);
    assert.equal(corridor.applied.length, 2);

    // The front desk comes back with a batch of three operations against old versions.
    frontDesk.offline = false;
    const report = await frontDesk.outbox.flush(frontDesk.cursor);
    frontDesk.cursor = report.cursor;
    settle(frontDesk, report);

    assert.equal(report.applied.length, 1, 'the field nobody touched still lands');
    assert.equal(report.conflicts.length, 2, 'the two fields that moved are held');
    const fields = Object.fromEntries(report.conflicts.map((result) => [result.status === 'conflict' ? result.field : '', result]));
    assert.deepEqual(Object.keys(fields).sort(), ['note', 'status']);

    const statusConflict = fields.status;
    if (statusConflict?.status !== 'conflict') throw new Error('expected a status conflict');
    assert.equal(statusConflict.yours, 'ready');
    assert.equal(statusConflict.theirs, 'cleaning');
    assert.equal(statusConflict.theirsActor, 'Nomsa');

    const noteConflict = fields.note;
    if (noteConflict?.status !== 'conflict') throw new Error('expected a note conflict');
    assert.equal(noteConflict.yours, 'Guest asked for a late check-out.');
    assert.equal(noteConflict.theirs, 'Bathroom floor still wet.');

    // The record keeps the values that won, and the assignee did land.
    const state = await itemFields(server.url, ROOM_4);
    assert.equal(state.status?.value, 'cleaning');
    assert.equal(state.note?.value, 'Bathroom floor still wet.');
    assert.equal(state.assignee?.value, 'Lerato');
    assert.equal((await openConflicts(server.url)).length, 2, 'two open conflicts on one item at once');

    // Decisions come one at a time, and each one lands on its own field.
    assert.equal((await resolve(server.url, statusConflict.conflictId, 'mine', 'Thabo', 'phone-front-desk')).status, 200);
    assert.equal((await openConflicts(server.url)).length, 1, 'resolving one field leaves the other open');
    assert.equal((await itemFields(server.url, ROOM_4)).status?.value, 'ready');
    assert.equal((await itemFields(server.url, ROOM_4)).note?.value, 'Bathroom floor still wet.');

    assert.equal((await resolve(server.url, noteConflict.conflictId, 'theirs', 'Thabo', 'phone-front-desk')).status, 200);
    assert.equal((await openConflicts(server.url)).length, 0);
    assert.equal((await serverNote(server.url, ROOM_4))?.value, 'Bathroom floor still wet.');

    // Both phones end up on the same record.
    await pull(server.url, frontDesk);
    await pull(server.url, housekeeping);
    const serverState = await itemFields(server.url, ROOM_4);
    for (const phone of [housekeeping, frontDesk]) {
        assert.equal(phone.local.get(ROOM_4)?.fields.status?.value, serverState.status?.value);
        assert.equal(phone.local.get(ROOM_4)?.fields.note?.value, serverState.note?.value);
        assert.equal(phone.local.get(ROOM_4)?.fields.assignee?.value, 'Lerato');
    }
});

test('a held status change cannot be resolved into a move the rules forbid', async (t) => {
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

    // Room 3 starts at cleaning. One phone says ready, the other says dirty.
    await housekeeping.outbox.set(ROOM_3, 'status', 'ready');
    await housekeeping.outbox.flush(0);
    await frontDesk.outbox.set(ROOM_3, 'status', 'dirty');
    const report = await frontDesk.outbox.flush(0);
    settle(frontDesk, report);
    const conflict = report.conflicts[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');
    assert.equal(conflict.yours, 'dirty');
    assert.equal(conflict.theirs, 'ready');

    // Ready cannot go back to dirty. Keeping my value would break that rule, so the
    // decision is refused, the record is untouched and the conflict stays open.
    const refused = await resolve(server.url, conflict.conflictId, 'mine', 'Thabo', 'phone-front-desk');
    assert.equal(refused.status, 409);
    assert.match(refused.error ?? '', /cannot move from ready to dirty/);
    assert.equal((await itemFields(server.url, ROOM_3)).status?.value, 'ready');
    assert.equal((await itemFields(server.url, ROOM_3)).status?.rev, 2);
    assert.equal((await openConflicts(server.url)).length, 1);

    // Taking the other value is always allowed, and closes it.
    assert.equal((await resolve(server.url, conflict.conflictId, 'theirs', 'Thabo', 'phone-front-desk')).status, 200);
    assert.equal((await openConflicts(server.url)).length, 0);
    assert.equal((await itemFields(server.url, ROOM_3)).status?.value, 'ready');
});

test('a decision made against a field that moved again is refused, and the card catches up', async (t) => {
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

    // Room 4 is assigned to Nomsa. Front desk reassigns it while offline.
    frontDesk.offline = true;
    await frontDesk.outbox.set(ROOM_4, 'assignee', 'Lerato');
    // The corridor phone reassigns it twice while the front desk is away.
    await housekeeping.outbox.set(ROOM_4, 'assignee', 'Sipho');
    await housekeeping.outbox.flush(0);
    await housekeeping.outbox.set(ROOM_4, 'assignee', 'Nomsa');
    await housekeeping.outbox.flush(0);

    frontDesk.offline = false;
    const report = await frontDesk.outbox.flush(frontDesk.cursor);
    frontDesk.cursor = report.cursor;
    settle(frontDesk, report);
    const conflict = report.conflicts[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');

    // Someone moves the field once more before the person decides.
    await housekeeping.outbox.set(ROOM_4, 'assignee', 'Lerato');
    await housekeeping.outbox.flush(0);
    await housekeeping.outbox.set(ROOM_4, 'assignee', 'Sipho');
    await housekeeping.outbox.flush(0);

    const refused = await resolve(server.url, conflict.conflictId, 'mine', 'Thabo', 'phone-front-desk');
    assert.equal(refused.status, 409);
    assert.match(refused.error ?? '', /changed again/);
    assert.equal((await itemFields(server.url, ROOM_4)).assignee?.value, 'Sipho');

    // The open conflict now carries what the field actually holds, so the next
    // decision is made against the truth instead of a version nobody can see.
    const open = await openConflicts(server.url);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.theirs, 'Sipho');
    assert.equal(open[0]?.currentRev, 5);
    assert.equal(open[0]?.mine, 'Lerato');

    // The person looks again and decides. Now it lands.
    assert.equal((await resolve(server.url, conflict.conflictId, 'mine', 'Thabo', 'phone-front-desk')).status, 200);
    assert.equal((await itemFields(server.url, ROOM_4)).assignee?.value, 'Lerato');
    assert.equal((await openConflicts(server.url)).length, 0);
});

test('a second stale write to a field already in conflict refreshes the one conflict', async (t) => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const housekeeping = device(server.url, 'phone-housekeeping', 'Nomsa');
    const frontDesk = device(server.url, 'phone-front-desk', 'Thabo');
    const manager = device(server.url, 'phone-office', 'Sipho');
    for (const phone of [housekeeping, frontDesk, manager]) await bootstrap(server.url, phone);

    await housekeeping.outbox.set(ROOM_4, 'note', 'Bathroom floor still wet.');
    await housekeeping.outbox.flush(0);

    await frontDesk.outbox.set(ROOM_4, 'note', 'Guest asked for a late check-out.');
    await frontDesk.outbox.flush(0);
    assert.equal((await openConflicts(server.url)).length, 1);

    // A third phone writes the same field from the same old version.
    await manager.outbox.set(ROOM_4, 'note', 'Towels short by two.');
    const report = await manager.outbox.flush(0);
    assert.equal(report.conflicts.length, 1);

    const open = await openConflicts(server.url);
    assert.equal(open.length, 1, 'one open conflict per field, not a pile');
    assert.equal(open[0]?.mine, 'Towels short by two.');
    assert.equal(open[0]?.theirs, 'Bathroom floor still wet.');
    assert.equal((await serverNote(server.url, ROOM_4))?.value, 'Bathroom floor still wet.');
});

test('a second create for an item that already exists is refused, and the first stands', async (t) => {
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

    const itemId = crypto.randomUUID();
    await housekeeping.outbox.create({
        id: itemId,
        kind: 'maintenance',
        room: 'Room 5',
        serviceDate: '2026-12-21',
        fields: { status: 'open', note: 'Shower head loose.' },
    });
    const created = await housekeeping.outbox.flush(0);
    assert.equal(created.applied.length, 1);

    // The same item id arrives again under a different operation id.
    await frontDesk.outbox.create({
        id: itemId,
        kind: 'maintenance',
        room: 'Room 5',
        serviceDate: '2026-12-21',
        fields: { status: 'open', note: 'Shower head loose.' },
    });
    const second = await frontDesk.outbox.flush(0);
    assert.equal(second.applied.length, 0);
    assert.equal(second.rejected.length, 1);
    const rejected = second.rejected[0];
    if (rejected?.status !== 'rejected') throw new Error('expected a rejection');
    assert.match(rejected.reason, /already exists/);

    const fields = await itemFields(server.url, itemId);
    assert.equal(fields.note?.value, 'Shower head loose.');
    assert.equal(fields.note?.rev, 1, 'the refusal wrote nothing');
});

test('a field the item kind does not carry is refused, and nothing is written', async (t) => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const housekeeping = device(server.url, 'phone-housekeeping', 'Nomsa');
    await bootstrap(server.url, housekeeping);

    // Priority belongs to maintenance tickets, not rooms.
    await housekeeping.outbox.set(ROOM_4, 'priority', 'urgent');
    const report = await housekeeping.outbox.flush(0);
    assert.equal(report.rejected.length, 1);
    const rejected = report.rejected[0];
    if (rejected?.status !== 'rejected') throw new Error('expected a rejection');
    assert.match(rejected.reason, /no priority field/);

    const fields = await itemFields(server.url, ROOM_4);
    assert.equal(fields.priority, undefined);
    assert.equal(fields.status?.rev, 1);
});

test('a held change whose winning value is empty can be resolved either way', async (t) => {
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

    // Room 4 is assigned to Nomsa. The corridor phone clears the assignee.
    await housekeeping.outbox.set(ROOM_4, 'assignee', null);
    await housekeeping.outbox.flush(0);
    assert.equal((await itemFields(server.url, ROOM_4)).assignee?.value, null);

    // The front desk, still holding the old version, assigns someone.
    await frontDesk.outbox.set(ROOM_4, 'assignee', 'Lerato');
    const report = await frontDesk.outbox.flush(0);
    settle(frontDesk, report);
    const conflict = report.conflicts[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');
    assert.equal(conflict.theirs, null, 'an empty value is a value, not a missing conflict');

    const open = await openConflicts(server.url);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.theirs, null);
    assert.equal(open[0]?.mine, 'Lerato');

    // Keeping mine writes it over the empty value.
    assert.equal((await resolve(server.url, conflict.conflictId, 'mine', 'Thabo', 'phone-front-desk')).status, 200);
    assert.equal((await itemFields(server.url, ROOM_4)).assignee?.value, 'Lerato');
    assert.equal((await openConflicts(server.url)).length, 0);

    // And the other way round: the empty value wins, and the conflict closes.
    await housekeeping.outbox.set(ROOM_4, 'note', null);
    await housekeeping.outbox.flush(0);
    await frontDesk.outbox.set(ROOM_4, 'note', 'Guest asked for a late check-out.');
    const noteReport = await frontDesk.outbox.flush(0);
    settle(frontDesk, noteReport);
    const noteConflict = noteReport.conflicts[0];
    if (noteConflict?.status !== 'conflict') throw new Error('expected a note conflict');
    assert.equal(noteConflict.theirs, null);
    assert.equal((await resolve(server.url, noteConflict.conflictId, 'theirs', 'Thabo', 'phone-front-desk')).status, 200);
    assert.equal((await itemFields(server.url, ROOM_4)).note?.value, null);
    assert.equal((await openConflicts(server.url)).length, 0);
});

test('a phone with a wrong clock cannot reorder anything', async (t) => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const post = async (body: unknown): Promise<{ results: { status: string }[]; cursor: number }> =>
        (await (
            await fetch(`${server.url}/sync`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            })
        ).json()) as { results: { status: string }[]; cursor: number };

    // A phone a few years ahead, then one a few years behind, arriving in that order.
    const first = await post({
        deviceId: 'phone-ahead',
        actor: 'Nomsa',
        ops: [
            {
                type: 'set',
                opId: crypto.randomUUID(),
                itemId: ROOM_4,
                field: 'note',
                value: 'written by a phone set to 2030',
                baseRev: 1,
                clientTs: '2030-01-01T00:00:00.000Z',
            },
        ],
    });
    assert.equal(first.results[0]?.status, 'applied');

    const second = await post({
        deviceId: 'phone-behind',
        actor: 'Thabo',
        ops: [
            {
                type: 'set',
                opId: crypto.randomUUID(),
                itemId: ROOM_4,
                field: 'note',
                value: 'written by a phone set to 2000',
                baseRev: 2,
                clientTs: '2000-01-01T00:00:00.000Z',
            },
        ],
    });
    assert.equal(second.results[0]?.status, 'applied');

    // The record carries server time, and the later arrival is the later change.
    const fields = (await (await fetch(`${server.url}/items/${ROOM_4}`)).json()) as {
        item: { fields: { note: { value: string; rev: number; updatedAt: string } } };
    };
    const stamp = Date.parse(fields.item.fields.note.updatedAt);
    assert.ok(Math.abs(Date.now() - stamp) < 5 * 60 * 1000, 'the change is stamped with server time, not the phone clock');
    assert.equal(fields.item.fields.note.rev, 3);
    assert.equal(fields.item.fields.note.value, 'written by a phone set to 2000');

    const changes = (await (await fetch(`${server.url}/changes?cursor=0&limit=500`)).json()) as {
        changes: { seq: number; actor: string; value: unknown; at: string }[];
    };
    const mine = changes.changes.filter((change) => typeof change.value === 'string' && change.value.startsWith('written by a phone'));
    assert.equal(mine.length, 2);
    assert.deepEqual(mine.map((change) => change.actor), ['Nomsa', 'Thabo'], 'arrival order decides, not the phone clock');
    for (const change of mine) assert.ok(Math.abs(Date.now() - Date.parse(change.at)) < 5 * 60 * 1000);
});
