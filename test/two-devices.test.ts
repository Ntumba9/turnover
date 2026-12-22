import assert from 'node:assert/strict';
import test from 'node:test';
import { seedDemo } from '../src/demo/seed.js';
import { startServer } from '../src/dev-server.js';
import { bootstrap, device, itemFields, openConflicts, pull, resolve, serverNote, settle } from './devices.js';
import { freshDb } from './helpers.js';

const ROOM_4 = '11111111-1111-4111-8111-111111111104';
const HOUSEKEEPING_NOTE = 'Bathroom floor still wet. Left a towel on the rail.';
const FRONT_DESK_NOTE = 'Guest asked for a late check-out, room needed by 2pm.';

/** The two phone demo, driven the way the browser app drives it. */
test('both phones offline, same room, same field: one lands and the other becomes a conflict a person resolves', async (t) => {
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

    // The corridor: neither phone can reach the server.
    housekeeping.offline = true;
    frontDesk.offline = true;
    await housekeeping.outbox.set(ROOM_4, 'note', HOUSEKEEPING_NOTE);
    await frontDesk.outbox.set(ROOM_4, 'note', FRONT_DESK_NOTE);
    assert.equal(housekeeping.local.get(ROOM_4)?.fields.note?.value, HOUSEKEEPING_NOTE);
    assert.equal(housekeeping.local.get(ROOM_4)?.fields.note?.pending, true);
    assert.deepEqual(await serverNote(server.url, ROOM_4), { value: '', rev: 1 }, 'nothing left either phone');

    // Housekeeping walks into signal first. Its note lands.
    housekeeping.offline = false;
    const first = await housekeeping.outbox.flush(housekeeping.cursor);
    housekeeping.cursor = first.cursor;
    assert.equal(first.applied.length, 1);
    assert.equal(first.conflicts.length, 0);
    assert.deepEqual(await serverNote(server.url, ROOM_4), { value: HOUSEKEEPING_NOTE, rev: 2 });
    assert.equal(housekeeping.local.get(ROOM_4)?.fields.note?.pending, false);

    // Front desk reconnects second. The field moved under it, so its note is held.
    frontDesk.offline = false;
    const second = await frontDesk.outbox.flush(frontDesk.cursor);
    frontDesk.cursor = second.cursor;
    settle(frontDesk, second);
    assert.equal(frontDesk.local.get(ROOM_4)?.fields.note?.value, HOUSEKEEPING_NOTE, 'the phone shows what the server holds while the decision is open');
    assert.equal(second.applied.length, 0);
    assert.equal(second.conflicts.length, 1);
    const conflict = second.conflicts[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');
    assert.equal(conflict.field, 'note');
    assert.equal(conflict.yours, FRONT_DESK_NOTE);
    assert.equal(conflict.theirs, HOUSEKEEPING_NOTE);
    assert.equal(conflict.theirsRev, 2);
    assert.equal(conflict.theirsActor, 'Nomsa');
    assert.ok(Number.isFinite(Date.parse(conflict.theirsAt)), 'the winning side carries a time');

    // Nothing was overwritten, and the conflict is on the server for both phones.
    assert.deepEqual(await serverNote(server.url, ROOM_4), { value: HOUSEKEEPING_NOTE, rev: 2 });
    const open = await openConflicts(server.url);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.mine, FRONT_DESK_NOTE);
    assert.equal(open[0]?.theirs, HOUSEKEEPING_NOTE);
    assert.equal(open[0]?.baseRev, 1);
    assert.equal(open[0]?.currentRev, 2);

    // A person at the front desk decides: keep my note.
    assert.equal((await resolve(server.url, conflict.conflictId, 'mine', 'Thabo', 'phone-front-desk')).status, 200);
    assert.deepEqual(await serverNote(server.url, ROOM_4), { value: FRONT_DESK_NOTE, rev: 3 });
    assert.equal((await openConflicts(server.url)).length, 0);

    // Both phones pull the decision and agree on the same value.
    for (const phone of [housekeeping, frontDesk]) {
        await pull(server.url, phone);
        assert.equal(phone.local.get(ROOM_4)?.fields.note?.value, FRONT_DESK_NOTE);
        assert.equal(phone.local.get(ROOM_4)?.fields.note?.rev, 3);
    }
});

test('taking the other value closes the conflict and keeps what the server holds', async (t) => {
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

    await housekeeping.outbox.set(ROOM_4, 'note', HOUSEKEEPING_NOTE);
    await housekeeping.outbox.flush(0);
    await frontDesk.outbox.set(ROOM_4, 'note', FRONT_DESK_NOTE);
    const report = await frontDesk.outbox.flush(0);
    settle(frontDesk, report);
    const conflict = report.conflicts[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');

    assert.equal((await resolve(server.url, conflict.conflictId, 'theirs', 'Thabo', 'phone-front-desk')).status, 200);
    assert.deepEqual(await serverNote(server.url, ROOM_4), { value: HOUSEKEEPING_NOTE, rev: 2 });
    assert.equal((await openConflicts(server.url)).length, 0);

    await pull(server.url, frontDesk);
    assert.equal(frontDesk.local.get(ROOM_4)?.fields.note?.value, HOUSEKEEPING_NOTE);
});

test('a status change that breaks the rule is refused, and the phone is told why', async (t) => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const housekeeping = device(server.url, 'phone-housekeeping', 'Nomsa');
    await bootstrap(server.url, housekeeping);

    // Room 4 is dirty; inspected is two steps away.
    await housekeeping.outbox.set(ROOM_4, 'status', 'inspected');
    const report = await housekeeping.outbox.flush(0);
    assert.equal(report.applied.length, 0);
    assert.equal(report.rejected.length, 1);
    const rejected = report.rejected[0];
    if (rejected?.status !== 'rejected') throw new Error('expected a rejection');
    assert.match(rejected.reason, /cannot move from dirty to inspected/);

    const fields = await itemFields(server.url, ROOM_4);
    assert.equal(fields.status?.value, 'dirty');
    assert.equal(fields.status?.rev, 1);
});
