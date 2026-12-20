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
