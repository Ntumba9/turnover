import assert from 'node:assert/strict';
import test from 'node:test';
import { createFetchHandler } from '../src/http/handler.js';
import { startServer } from '../src/server.js';
import { freshDb } from './helpers.js';

test('the sync endpoint applies a create and reports a conflict over HTTP', async () => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    const itemId = crypto.randomUUID();

    const post = (path: string, body: unknown) =>
        fetch(`${server.url}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });

    const created = await post('/sync', {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId,
                kind: 'housekeeping',
                room: 'Room 4',
                serviceDate: '2026-12-21',
                fields: { status: 'dirty' },
            },
        ],
    });
    assert.equal(created.status, 200);
    const createdBody = (await created.json()) as { results: { status: string }[] };
    assert.equal(createdBody.results[0]?.status, 'applied');

    const first = await post('/sync', {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'status', value: 'cleaning', baseRev: 1 }],
    });
    const second = await post('/sync', {
        deviceId: 'phone-front-desk',
        actor: 'Front desk',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'status', value: 'ready', baseRev: 1 }],
    });

    const firstBody = (await first.json()) as { results: { status: string }[] };
    const secondBody = (await second.json()) as { results: { status: string }[] };
    assert.equal(firstBody.results[0]?.status, 'applied');
    assert.equal(secondBody.results[0]?.status, 'conflict');

    const conflicts = await fetch(`${server.url}/conflicts`).then((r) => r.json() as Promise<{ conflicts: unknown[] }>);
    assert.equal(conflicts.conflicts.length, 1);

    const items = await fetch(`${server.url}/items`).then((r) => r.json() as Promise<{ items: { fields: { status?: { value: unknown } } }[] }>);
    assert.equal(items.items[0]?.fields.status?.value, 'cleaning');

    await server.close();
    await db.close();
});

test('the room list can be asked for a window of days', async (t) => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    const create = (room: string, serviceDate: string) =>
        fetch(`${server.url}/sync`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                deviceId: 'phone-front-desk',
                actor: 'Front desk',
                ops: [
                    {
                        type: 'create',
                        opId: crypto.randomUUID(),
                        itemId: crypto.randomUUID(),
                        kind: 'housekeeping',
                        room,
                        serviceDate,
                        fields: { status: 'dirty' },
                    },
                ],
            }),
        });
    for (const [room, day] of [
        ['Room 1', '2026-12-29'],
        ['Room 2', '2026-12-30'],
        ['Room 3', '2026-12-31'],
    ] as const) {
        assert.equal((await create(room, day)).status, 200);
    }

    const rooms = async (query: string) => {
        const response = await fetch(`${server.url}/items${query}`);
        assert.equal(response.status, 200);
        const body = (await response.json()) as { items: { room: string }[] };
        return body.items.map((item) => item.room).sort();
    };

    assert.deepEqual(await rooms(''), ['Room 1', 'Room 2', 'Room 3'], 'no window is every room');
    assert.deepEqual(await rooms('?from=2026-12-30'), ['Room 2', 'Room 3']);
    assert.deepEqual(await rooms('?to=2026-12-30'), ['Room 1', 'Room 2']);
    assert.deepEqual(await rooms('?from=2026-12-30&to=2026-12-30'), ['Room 2']);

    const bad = await fetch(`${server.url}/items?from=yesterday`);
    assert.equal(bad.status, 400);
    const backwards = await fetch(`${server.url}/items?from=2026-12-31&to=2026-12-30`);
    assert.equal(backwards.status, 400);
});

test('the phones are told who works here when the lodge says so', async (t) => {
    const db = await freshDb();
    const previous = process.env.TURNOVER_STAFF;
    t.after(async () => {
        if (previous === undefined) delete process.env.TURNOVER_STAFF;
        else process.env.TURNOVER_STAFF = previous;
        await db.close();
    });
    const call = createFetchHandler({ db, demo: false });

    const plain = (await (await call(new Request('https://turnover.test/health'))).json()) as { staff: string[] };
    assert.deepEqual(plain.staff, [], 'unset: the app keeps its own three names');

    process.env.TURNOVER_STAFF = ' Ayanda ,, Thandi , Sipho ';
    const named = (await (await call(new Request('https://turnover.test/health'))).json()) as { staff: string[] };
    assert.deepEqual(named.staff, ['Ayanda', 'Thandi', 'Sipho'], 'trimmed, empty ones dropped, in the order given');

    process.env.TURNOVER_STAFF = Array.from({ length: 20 }, (_, index) => `P${index}`).join(',');
    const many = (await (await call(new Request('https://turnover.test/health'))).json()) as { staff: string[] };
    assert.equal(many.staff.length, 12, 'a phone menu, not a staff list for the whole chain');
});

test('the removed rooms for a window of days are readable over HTTP, with who removed them', async () => {
    const db = await freshDb();
    const server = await startServer(db, 0);
    const post = (path: string, body: unknown) =>
        fetch(`${server.url}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    const make = async (itemId: string, room: string, serviceDate: string) => {
        await post('/sync', {
            deviceId: 'phone-front-desk',
            actor: 'Thabo',
            ops: [
                {
                    type: 'create',
                    opId: crypto.randomUUID(),
                    itemId,
                    kind: 'housekeeping',
                    room,
                    serviceDate,
                    fields: { status: 'dirty' },
                },
            ],
        });
    };
    const remove = async (itemId: string) => {
        await post('/sync', {
            deviceId: 'phone-front-desk',
            actor: 'Thabo',
            ops: [{ type: 'delete', opId: crypto.randomUUID(), itemId, base: { status: 1 } }],
        });
    };

    const tonight = crypto.randomUUID();
    const tomorrow = crypto.randomUUID();
    await make(tonight, 'Room 4', '2026-12-21');
    await make(tomorrow, 'Room 9', '2026-12-22');
    await remove(tonight);

    const answer = await fetch(`${server.url}/removed?from=2026-12-21&to=2026-12-21`);
    assert.equal(answer.status, 200);
    const body = (await answer.json()) as { removed: { id: string; room: string; serviceDate: string; actor: string; removedAt: string }[] };
    assert.equal(body.removed.length, 1, 'only the day asked for');
    assert.equal(body.removed[0]?.id, tonight);
    assert.equal(body.removed[0]?.room, 'Room 4');
    assert.equal(body.removed[0]?.serviceDate, '2026-12-21');
    assert.equal(body.removed[0]?.actor, 'Thabo', 'the desk can say who took it off the list');
    assert.match(body.removed[0]?.removedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);

    const wider = await fetch(`${server.url}/removed?from=2026-12-21&to=2026-12-22`);
    const both = (await wider.json()) as { removed: unknown[] };
    assert.equal(both.removed.length, 1, 'the room that is still on the list is not in the removed list');

    const bad = await fetch(`${server.url}/removed?from=yesterday`);
    assert.equal(bad.status, 400);

    await server.close();
    await db.close();
});
