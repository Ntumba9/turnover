import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryOutboxStore, Outbox } from '../src/outbox/outbox.js';
import { applyBatch } from '../src/sync/apply.js';
import { getItem } from '../src/sync/read.js';
import type { Op, SetOp, SyncRequest, SyncResponse } from '../src/sync/protocol.js';
import { freshDb } from './helpers.js';

function realClient(db: Awaited<ReturnType<typeof freshDb>>) {
    return {
        sync: (request: { deviceId: string; actor: string; ops: Op[]; cursor?: number }): Promise<SyncResponse> =>
            applyBatch(db, { ...request, ops: request.ops } as SyncRequest),
    };
}

test('two edits to the same field before a flush collapse into one operation', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    const outbox = new Outbox(new MemoryOutboxStore(), realClient(db), { deviceId: 'phone-a', actor: 'Nomsa' });

    await outbox.create({
        id: itemId,
        kind: 'housekeeping',
        room: 'Room 4',
        serviceDate: '2026-12-21',
        fields: { status: 'dirty', note: '' },
    });
    await outbox.flush();
    assert.equal((await outbox.pending()).length, 0);
    assert.equal(outbox.localState().rev(itemId, 'note'), 1);

    await outbox.set(itemId, 'note', 'first thought');
    await outbox.set(itemId, 'note', 'guest asked for extra towels');

    const pending = await outbox.pending();
    const noteOps = pending.filter(
        (entry): entry is typeof entry & { op: SetOp } => entry.op.type === 'set' && entry.op.field === 'note',
    );
    assert.equal(noteOps.length, 1);
    assert.equal(noteOps[0]?.op.value, 'guest asked for extra towels');
    assert.equal(noteOps[0]?.op.baseRev, 1, 'the collapsed operation keeps the version it started from');

    const report = await outbox.flush();
    assert.equal(report.applied.length, 1);
    const item = await getItem(db, itemId);
    assert.equal(item?.fields.note?.value, 'guest asked for extra towels');
    assert.equal(item?.fields.note?.rev, 2);

    await db.close();
});

test('a dropped connection keeps the queue, and the retry applies once', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();

    let failNext = false;
    const outbox = new Outbox(
        new MemoryOutboxStore(),
        {
            sync: async (request) => {
                if (failNext) {
                    failNext = false;
                    throw new Error('network down');
                }
                return applyBatch(db, request as SyncRequest);
            },
        },
        { deviceId: 'phone-a', actor: 'Nomsa' },
    );

    await outbox.create({
        id: itemId,
        kind: 'housekeeping',
        room: 'Room 4',
        serviceDate: '2026-12-21',
        fields: { status: 'dirty' },
    });
    await outbox.flush();
    await outbox.set(itemId, 'status', 'cleaning');

    const queued = await outbox.pending();
    assert.equal(queued.length, 1);

    failNext = true;
    await assert.rejects(() => outbox.flush(), /network down/);
    assert.equal((await outbox.pending()).length, 1, 'a failed flush keeps the operation queued');

    const report = await outbox.flush();
    assert.equal(report.applied.length, 1);
    assert.equal((await outbox.pending()).length, 0);

    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.value, 'cleaning');
    assert.equal(item?.fields.status?.rev, 2);

    // The same batch sent again, as if the response had been lost, changes nothing.
    const replay = await applyBatch(db, {
        deviceId: 'phone-a',
        actor: 'Nomsa',
        ops: queued.map((entry) => entry.op),
    });
    assert.equal(replay.results[0]?.status, 'applied');
    const after = await getItem(db, itemId);
    assert.equal(after?.fields.status?.rev, 2);

    await db.close();
});

test('a removal that has not left the phone is taken back out of the queue', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    const outbox = new Outbox(new MemoryOutboxStore(), realClient(db), { deviceId: 'phone-a', actor: 'Nomsa' });

    await outbox.create({
        id: itemId,
        kind: 'housekeeping',
        room: 'Room 4',
        serviceDate: '2026-12-21',
        fields: { status: 'dirty' },
    });
    await outbox.flush();

    assert.ok(await outbox.remove(itemId), 'the removal is queued');
    assert.equal((await outbox.pending()).length, 1);

    assert.equal(await outbox.restore(itemId), null, 'nothing to send: the room never left this phone');
    assert.equal((await outbox.pending()).length, 0);
    assert.ok(outbox.localState().get(itemId), 'the room is still on the phone');

    const report = await outbox.flush();
    assert.equal(report.removed.length + report.restored.length, 0);
    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.value, 'dirty', 'the server never heard about the removal');

    await db.close();
});

test('a removal the server took comes back as a restore on the queue, once', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    const outbox = new Outbox(new MemoryOutboxStore(), realClient(db), { deviceId: 'phone-a', actor: 'Nomsa' });

    await outbox.create({
        id: itemId,
        kind: 'housekeeping',
        room: 'Room 4',
        serviceDate: '2026-12-21',
        fields: { status: 'dirty' },
    });
    await outbox.flush();
    await outbox.remove(itemId);
    const gone = await outbox.flush();
    assert.equal(gone.removed.length, 1);
    assert.equal(outbox.localState().get(itemId), undefined, 'the phone dropped it when the server said so');
    assert.equal(await getItem(db, itemId), null);

    const opId = await outbox.restore(itemId);
    assert.ok(opId);
    assert.equal(await outbox.restore(itemId), opId, 'a second press does not queue a second restore');

    const report = await outbox.flush();
    assert.equal(report.restored.length, 1);
    const item = await getItem(db, itemId);
    assert.equal(item?.fields.status?.value, 'dirty');
    assert.ok(outbox.localState().get(itemId) === undefined, 'the fields come back on the pull, not from the queue');

    await db.close();
});

test('a phone held by somebody else writes as them from then on', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    const outbox = new Outbox(new MemoryOutboxStore(), realClient(db), { deviceId: 'phone-a', actor: 'Nomsa' });

    await outbox.create({
        id: itemId,
        kind: 'housekeeping',
        room: 'Room 4',
        serviceDate: '2026-12-21',
        fields: { status: 'dirty' },
    });
    await outbox.flush();
    assert.equal((await getItem(db, itemId))?.fields.status?.actor, 'Nomsa');

    // Nomsa hands the phone over in the corridor.
    outbox.setActor('Lerato');
    await outbox.set(itemId, 'note', 'Handed over, carpet still wet.');
    await outbox.flush();

    const item = await getItem(db, itemId);
    assert.equal(item?.fields.note?.actor, 'Lerato', 'the note is in the name of whoever is holding the phone');
    assert.equal(item?.fields.status?.actor, 'Nomsa', 'and what Nomsa did stays hers');

    await db.close();
});

test('a write the server held as a decision stops looking like it is still on its way', async () => {
    const db = await freshDb();
    const itemId = crypto.randomUUID();
    const phone = new Outbox(new MemoryOutboxStore(), realClient(db), { deviceId: 'phone-a', actor: 'Nomsa' });
    const desk = new Outbox(new MemoryOutboxStore(), realClient(db), { deviceId: 'phone-desk', actor: 'Thabo' });

    await phone.create({
        id: itemId,
        kind: 'housekeeping',
        room: 'Room 4',
        serviceDate: '2026-12-21',
        fields: { status: 'dirty', note: 'Two guests.' },
    });
    await phone.flush();
    // The desk phone has the room on it, as a phone that has synced would.
    desk.localState().put({
        id: itemId,
        kind: 'housekeeping',
        room: 'Room 4',
        serviceDate: '2026-12-21',
        fields: { status: { value: 'dirty', rev: 1, pending: false }, note: { value: 'Two guests.', rev: 1, pending: false } },
    });

    // Both phones write the note from the version they last saw, so the second one
    // is held as a decision.
    await phone.set(itemId, 'note', 'Nomsa says late checkout.');
    await phone.flush();
    await desk.flush();
    await desk.set(itemId, 'note', 'Thabo says key at the desk.');
    const held = await desk.flush();
    assert.equal(held.conflicts.length, 1);

    // The phone that lost is not still waiting to send: the field is the server's
    // again, and the decision is what asks the question.
    assert.equal(desk.localState().get(itemId)?.fields.note?.pending, false, 'not pending after a decision');

    // So the next word from the server lands, which is how the two phones stop
    // showing different notes for the same room.
    desk.localState().mergeChanges([
        { seq: 99, itemId, field: 'note', value: 'Settled: late checkout.', rev: 9, actor: 'Front desk', deviceId: 'board', at: new Date().toISOString(), reason: 'edit' },
    ]);
    assert.equal(desk.localState().get(itemId)?.fields.note?.value, 'Settled: late checkout.');

    await db.close();
});
