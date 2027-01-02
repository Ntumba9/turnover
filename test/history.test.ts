import assert from 'node:assert/strict';
import test from 'node:test';
import { startServer } from '../src/server.js';
import { applyBatch } from '../src/sync/apply.js';
import { resolveConflict } from '../src/sync/read.js';
import { createItem, freshDb } from './helpers.js';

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

test('history pages backwards without losing or repeating a change', async (t) => {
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
                room: 'Room 5',
                serviceDate: '2026-12-29',
                fields: { status: 'dirty', note: '' },
            },
        ],
    });
    const writes: [string, unknown, number][] = [
        ['status', 'cleaning', 1],
        ['note', 'Carpet again', 1],
        ['assignee', 'Nomsa', 1],
    ];
    for (const [field, value, baseRev] of writes) {
        await applyBatch(db, {
            deviceId: 'phone-housekeeping',
            actor: 'Nomsa',
            ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: field as never, value, baseRev }],
        });
    }

    const first = await fetch(`${server.url}/items/${itemId}/history?limit=2`);
    const firstBody = (await first.json()) as { history: { seq: number }[]; hasMore: boolean };
    assert.equal(firstBody.history.length, 2);
    assert.equal(firstBody.hasMore, true);

    const next = await fetch(`${server.url}/items/${itemId}/history?limit=2&before=${firstBody.history[1]?.seq}`);
    const nextBody = (await next.json()) as { history: { seq: number }[]; hasMore: boolean };
    assert.equal(nextBody.hasMore, false);

    const whole = await fetch(`${server.url}/items/${itemId}/history`);
    const wholeBody = (await whole.json()) as { history: { seq: number }[] };
    const paged = [...firstBody.history, ...nextBody.history].map((entry) => entry.seq);
    assert.deepEqual(paged, wholeBody.history.map((entry) => entry.seq), 'every change appears once across the pages');
});

test('a removed room keeps its history, including the removal itself', async (t) => {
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
                room: 'Room 6',
                serviceDate: '2026-12-29',
                fields: { status: 'dirty', note: '' },
            },
        ],
    });
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [{ type: 'delete', opId: crypto.randomUUID(), itemId, base: { status: 1, note: 1 } }],
    });

    const response = await fetch(`${server.url}/items/${itemId}/history`);
    assert.equal(response.status, 200, 'the room is gone from the list, not from the record');
    const body = (await response.json()) as { history: { field: string; value: { room?: string } }[] };
    assert.equal(body.history[0]?.field, 'record');
    assert.equal(body.history[0]?.value.room, 'Room 6');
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

test('the decisions filter leaves only the moves that were decisions', async (t) => {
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
                room: 'Room 2',
                serviceDate: '2026-12-30',
                fields: { status: 'dirty', note: 'Quiet room' },
            },
        ],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'status', value: 'cleaning', baseRev: 1 }],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'note', value: 'Carpet again', baseRev: 1 }],
    });

    const all = await fetch(`${server.url}/items/${itemId}/history`);
    const allBody = (await all.json()) as { history: { field: string }[] };
    assert.ok(allBody.history.some((entry) => entry.field === 'note'));

    const decisions = await fetch(`${server.url}/items/${itemId}/history?fields=status,record`);
    const decisionsBody = (await decisions.json()) as { history: { field: string }[] };
    assert.deepEqual([...new Set(decisionsBody.history.map((entry) => entry.field))], ['status']);

    const wrong = await fetch(`${server.url}/items/${itemId}/history?fields=colour`);
    assert.equal(wrong.status, 400, 'an unknown field is a mistake, not an empty answer');
});

test('the shift reads every change in a window with the room it belongs to', async (t) => {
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
                room: 'Room 7',
                serviceDate: '2026-12-30',
                fields: { status: 'dirty' },
            },
        ],
    });
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'status', value: 'cleaning', baseRev: 1 }],
    });

    const from = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const to = new Date(Date.now() + 60 * 1000).toISOString();
    const response = await fetch(`${server.url}/shift?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
        changes: { room: string; field: string; actor: string }[];
        counts: Record<string, number>;
    };
    assert.ok(body.changes.length >= 2);
    assert.ok(body.changes.every((change) => change.room === 'Room 7'), 'each change carries its room');
    assert.equal(body.counts.status, 2, 'the first status and the move to cleaning');

    const decisions = await fetch(
        `${server.url}/shift?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&fields=status,record`,
    );
    const decisionsBody = (await decisions.json()) as { changes: { field: string }[] };
    assert.ok(decisionsBody.changes.every((change) => ['status', 'record'].includes(change.field)));

    const backwards = await fetch(`${server.url}/shift?from=${encodeURIComponent(to)}&to=${encodeURIComponent(from)}`);
    assert.equal(backwards.status, 400, 'a window that runs backwards is refused');
});

test('an empty shift says when the property last changed', async (t) => {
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
                room: 'Room 8',
                serviceDate: '2026-12-30',
                fields: { status: 'dirty', note: 'Towel run.' },
            },
        ],
    });
    // A decision and a note edit, both aged so a window can sit after them. A board
    // opened on a quiet morning should learn when the property was last touched.
    const decided = new Date(Date.now() - 30 * 60 * 60 * 1000);
    const noted = new Date(Date.now() - 26 * 60 * 60 * 1000);
    await db.query(
        `UPDATE change SET at = CASE field WHEN 'status' THEN $2::timestamptz ELSE $3::timestamptz END
         WHERE item_id = $1`,
        [itemId, decided.toISOString(), noted.toISOString()],
    );

    const from = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const to = new Date().toISOString();
    const response = await fetch(`${server.url}/shift?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { changes: unknown[]; lastChangeAt: string | null };
    assert.deepEqual(body.changes, []);
    assert.equal(
        body.lastChangeAt,
        noted.toISOString(),
        'the newest change outside the window is reported, so the board can point at it',
    );

    // Under the decisions filter the pointer is the last decision, not the last note
    // edit, so it lands on a window the filter will actually show something in.
    const decisions = await fetch(
        `${server.url}/shift?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&fields=status,record`,
    );
    const decisionsBody = (await decisions.json()) as { lastChangeAt: string | null };
    assert.equal(decisionsBody.lastChangeAt, decided.toISOString(), 'a note edit is not the last decision');

    // A database where nothing has ever happened has nothing to point at.
    const emptyDb = await freshDb();
    const emptyServer = await startServer(emptyDb, 0);
    t.after(async () => {
        await emptyServer.close();
        await emptyDb.close();
    });
    const quiet = await fetch(`${emptyServer.url}/shift`);
    const quietBody = (await quiet.json()) as { lastChangeAt: string | null };
    assert.equal(quietBody.lastChangeAt, null);
});

test('the decisions filter shows decisions, not status moves', async (t) => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const itemId = crypto.randomUUID();
    await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [createItem(itemId, { status: 'dirty', note: 'Two guests.' })],
    });
    // An ordinary note edit, which the filter is meant to hide.
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'note', value: 'Carpet again', baseRev: 1 }],
    });
    // A status move, which is not a decision either.
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'status', value: 'cleaning', baseRev: 1 }],
    });
    // A decision the desk settled, which is.
    const clash = await applyBatch(db, {
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'note', value: 'Guest left a bag.', baseRev: 9 }],
    });
    const conflict = clash.results[0];
    if (conflict?.status !== 'conflict') throw new Error('expected a conflict');
    await resolveConflict(db, {
        conflictId: conflict.conflictId,
        resolution: 'mine',
        actor: 'Front desk',
        deviceId: 'board',
        session: 'shared',
    });

    const filtered = await fetch(`${server.url}/items/${itemId}/history?only=decisions`);
    const body = (await filtered.json()) as { history: { field: string; reason: string }[] };
    assert.deepEqual(
        body.history.map((entry) => [entry.field, entry.reason]),
        [['note', 'took']],
        'only the decision, with why it happened',
    );

    const everything = await fetch(`${server.url}/items/${itemId}/history`);
    const all = (await everything.json()) as { history: unknown[] };
    assert.ok(all.history.length > body.history.length, 'the unfiltered record still has it all');
});
