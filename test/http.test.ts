import assert from 'node:assert/strict';
import test from 'node:test';
import { startServer } from '../src/dev-server.js';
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
