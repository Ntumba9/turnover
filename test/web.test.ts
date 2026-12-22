import assert from 'node:assert/strict';
import test from 'node:test';
import { DEMO_ITEMS, resetDemo, seedDemo } from '../src/demo/seed.js';
import { startServer } from '../src/dev-server.js';
import { applyBatch } from '../src/sync/apply.js';
import { count, freshDb } from './helpers.js';

test('the app is served from the repository, and nothing outside it is', async () => {
    const db = await freshDb();
    const server = await startServer(db, 0);

    const page = await fetch(`${server.url}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await page.text(), /Turnover/);

    const css = await fetch(`${server.url}/app.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') ?? '', /text\/css/);

    const outside = await fetch(`${server.url}/../package.json`);
    assert.equal(outside.status, 404);
    const missing = await fetch(`${server.url}/nope.js`);
    assert.equal(missing.status, 404);

    await server.close();
    await db.close();
});

test('the demo rooms are seeded once', async () => {
    const db = await freshDb();
    assert.equal(await seedDemo(db), DEMO_ITEMS.length);
    assert.equal(await count(db, 'work_item'), DEMO_ITEMS.length);
    assert.equal(await seedDemo(db), 0, 'a second seed leaves the rooms alone');
    assert.equal(await count(db, 'work_item'), DEMO_ITEMS.length);

    await db.close();
});

test('a reset puts the same rooms back and clears the decisions', async () => {
    const db = await freshDb();
    await seedDemo(db);
    const room = DEMO_ITEMS[3]!.id;
    await applyBatch(db, {
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [
            { type: 'set', opId: crypto.randomUUID(), itemId: room, field: 'note', value: 'scribbled', baseRev: 1 },
            { type: 'set', opId: crypto.randomUUID(), itemId: room, field: 'note', value: 'scribbled again', baseRev: 1 },
        ],
    });
    assert.equal(await count(db, 'conflict'), 1);

    assert.equal(await resetDemo(db), DEMO_ITEMS.length);
    assert.equal(await count(db, 'work_item'), DEMO_ITEMS.length);
    assert.equal(await count(db, 'conflict'), 0);
    const note = await db.query<{ value: string }>(
        'SELECT value FROM work_item_field WHERE item_id = $1 AND field = $2',
        [room, 'note'],
    );
    assert.equal(note.rows[0]?.value, '');

    await db.close();
});

test('the reset route is closed unless the service was started for a demo', async () => {
    const db = await freshDb();
    const server = await startServer(db, 0);

    assert.equal((await fetch(`${server.url}/demo/reset`, { method: 'POST' })).status, 404);

    process.env.TURNOVER_DEMO = '1';
    const health = (await (await fetch(`${server.url}/health`)).json()) as { demo: boolean };
    assert.equal(health.demo, true);
    const open = await fetch(`${server.url}/demo/reset`, { method: 'POST' });
    assert.equal(open.status, 200);
    assert.equal(((await open.json()) as { seeded: number }).seeded, DEMO_ITEMS.length);
    delete process.env.TURNOVER_DEMO;

    await server.close();
    await db.close();
});
