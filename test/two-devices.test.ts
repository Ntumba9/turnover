import assert from 'node:assert/strict';
import test from 'node:test';
import { seedDemo } from '../src/demo/seed.js';
import { LocalStore, MemoryOutboxStore, Outbox } from '../src/outbox/outbox.js';
import { startServer } from '../src/server.js';
import type { Op, SyncResponse } from '../src/sync/protocol.js';
import type { FlushReport } from '../src/outbox/outbox.js';
import { freshDb } from './helpers.js';

const ROOM_4 = '11111111-1111-4111-8111-111111111104';
const HOUSEKEEPING_NOTE = 'Bathroom floor still wet. Left a towel on the rail.';
const FRONT_DESK_NOTE = 'Guest asked for a late check-out, room needed by 2pm.';

interface Device {
    offline: boolean;
    outbox: Outbox;
    local: LocalStore;
    cursor: number;
}

function device(url: string, deviceId: string, actor: string): Device {
    const state = { offline: false, cursor: 0, local: new LocalStore() } as Device;
    const client = {
        sync: async (request: { deviceId: string; actor: string; ops: Op[]; cursor?: number }): Promise<SyncResponse> => {
            if (state.offline) throw new Error('no signal on this phone');
            const response = await fetch(`${url}/sync`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(request),
            });
            if (!response.ok) throw new Error(`sync failed with ${response.status}`);
            return (await response.json()) as SyncResponse;
        },
    };
    state.outbox = new Outbox(new MemoryOutboxStore(), client, { deviceId, actor }, state.local);
    return state;
}

/**
 * The app's rule for a held change: the field goes back onto the server's value
 * at the version the server reported, and the conflict card keeps both sides. The
 * engine on its own leaves the losing value marked pending, because a queued write
 * still sits on top of it.
 */
function settle(target: Device, report: FlushReport): void {
    for (const result of report.conflicts) {
        if (result.status !== 'conflict') continue;
        const item = target.local.get(result.itemId);
        if (!item) continue;
        target.local.put({
            ...item,
            fields: { ...item.fields, [result.field]: { value: result.theirs, rev: result.theirsRev, pending: false } },
        });
    }
}

async function bootstrap(url: string, target: Device): Promise<void> {
    const body = (await (await fetch(`${url}/items`)).json()) as {
        items: {
            id: string;
            kind: 'housekeeping' | 'maintenance';
            room: string;
            serviceDate: string;
            fields: Record<string, { value: unknown; rev: number }>;
        }[];
    };
    for (const item of body.items) {
        const fields: Record<string, { value: unknown; rev: number; pending: boolean }> = {};
        for (const [field, state] of Object.entries(item.fields)) fields[field] = { value: state.value, rev: state.rev, pending: false };
        target.local.put({ id: item.id, kind: item.kind, room: item.room, serviceDate: item.serviceDate, fields });
    }
}

async function serverNote(url: string): Promise<{ value: unknown; rev: number } | null> {
    const body = (await (await fetch(`${url}/items/${ROOM_4}`)).json()) as {
        item: { fields: { note?: { value: unknown; rev: number } } };
    };
    const note = body.item.fields.note;
    return note ? { value: note.value, rev: note.rev } : null;
}

interface OpenConflict {
    id: string;
    mine: unknown;
    theirs: unknown;
    baseRev: number;
    currentRev: number;
}

async function openConflicts(url: string): Promise<OpenConflict[]> {
    const body = (await (await fetch(`${url}/conflicts`)).json()) as { conflicts: OpenConflict[] };
    return body.conflicts;
}

async function resolve(url: string, conflictId: string, resolution: 'mine' | 'theirs', actor: string, deviceId: string): Promise<number> {
    const response = await fetch(`${url}/conflicts/${conflictId}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution, actor, deviceId }),
    });
    return response.status;
}

/** The two phone demo, driven the way the browser app drives it. */
test('both phones offline, same room, same field: one lands and the other becomes a conflict a person resolves', async () => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);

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
    assert.deepEqual(await serverNote(server.url), { value: '', rev: 1 }, 'nothing left either phone');

    // Housekeeping walks into signal first. Its note lands.
    housekeeping.offline = false;
    const first = await housekeeping.outbox.flush(housekeeping.cursor);
    housekeeping.cursor = first.cursor;
    assert.equal(first.applied.length, 1);
    assert.equal(first.conflicts.length, 0);
    assert.deepEqual(await serverNote(server.url), { value: HOUSEKEEPING_NOTE, rev: 2 });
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
    assert.deepEqual(await serverNote(server.url), { value: HOUSEKEEPING_NOTE, rev: 2 });
    const open = await openConflicts(server.url);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.mine, FRONT_DESK_NOTE);
    assert.equal(open[0]?.theirs, HOUSEKEEPING_NOTE);
    assert.equal(open[0]?.baseRev, 1);
    assert.equal(open[0]?.currentRev, 2);

    // A person at the front desk decides: keep my note.
    assert.equal(await resolve(server.url, conflict.conflictId, 'mine', 'Thabo', 'phone-front-desk'), 200);
    assert.deepEqual(await serverNote(server.url), { value: FRONT_DESK_NOTE, rev: 3 });
    assert.equal((await openConflicts(server.url)).length, 0);

    // Both phones pull the decision and agree on the same value.
    for (const phone of [housekeeping, frontDesk]) {
        const pulled = (await (await fetch(`${server.url}/changes?cursor=${phone.cursor}`)).json()) as { changes: never[]; cursor: number };
        phone.local.mergeChanges(pulled.changes);
        phone.cursor = pulled.cursor;
        assert.equal(phone.local.get(ROOM_4)?.fields.note?.value, FRONT_DESK_NOTE);
        assert.equal(phone.local.get(ROOM_4)?.fields.note?.rev, 3);
    }

    await server.close();
    await db.close();
});

test('taking the other value closes the conflict and keeps what the server holds', async () => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);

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

    assert.equal(await resolve(server.url, conflict.conflictId, 'theirs', 'Thabo', 'phone-front-desk'), 200);
    assert.deepEqual(await serverNote(server.url), { value: HOUSEKEEPING_NOTE, rev: 2 });
    assert.equal((await openConflicts(server.url)).length, 0);

    const pulled = (await (await fetch(`${server.url}/changes?cursor=${frontDesk.cursor}`)).json()) as { changes: never[]; cursor: number };
    frontDesk.local.mergeChanges(pulled.changes);
    assert.equal(frontDesk.local.get(ROOM_4)?.fields.note?.value, HOUSEKEEPING_NOTE);

    await server.close();
    await db.close();
});

test('a status change that breaks the rule is refused, and the phone is told why', async () => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);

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

    const body = (await (await fetch(`${server.url}/items/${ROOM_4}`)).json()) as {
        item: { fields: { status: { value: unknown; rev: number } } };
    };
    assert.equal(body.item.fields.status.value, 'dirty');
    assert.equal(body.item.fields.status.rev, 1);

    await server.close();
    await db.close();
});
