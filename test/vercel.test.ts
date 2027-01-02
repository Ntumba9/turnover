import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { connectPglite } from '../src/db/pglite.js';
import { DEMO_ITEMS } from '../src/demo/seed.js';
import { createFetchHandler } from '../src/http/handler.js';
import { bootstrap, prepareDatabase } from '../src/http/lambda.js';
import { freshDb } from './helpers.js';

const publicDir = join(process.cwd(), 'public');

function handler(db: Awaited<ReturnType<typeof freshDb>>) {
    return createFetchHandler({ db, staticRoot: publicDir });
}

test('the deployed handler serves the app and the API from the same router', async (t) => {
    const db = await freshDb();
    t.after(async () => {
        await db.close();
    });
    const fetch = handler(db);

    const page = await fetch(new Request('https://turnover.test/'));
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await page.text(), /Turnover/);

    const css = await fetch(new Request('https://turnover.test/app.css'));
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') ?? '', /text\/css/);

    const health = await fetch(new Request('https://turnover.test/health'));
    assert.deepEqual(await health.json(), { ok: true, demo: false, publicDemo: false, staff: [] });

    const missing = await fetch(new Request('https://turnover.test/nope'));
    assert.equal(missing.status, 404);

    const outside = await fetch(new Request('https://turnover.test/../package.json'));
    assert.equal(outside.status, 404, 'nothing outside the app directory is served');
});

test('the deployed handler applies a sync batch and reports a conflict', async (t) => {
    const db = await freshDb();
    t.after(async () => {
        await db.close();
    });
    const fetch = handler(db);
    const itemId = crypto.randomUUID();
    const post = (body: unknown) =>
        fetch(
            new Request('https://turnover.test/sync', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            }),
        );

    const created = await post({
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [
            {
                type: 'create',
                opId: crypto.randomUUID(),
                itemId,
                kind: 'housekeeping',
                room: 'Room 9',
                serviceDate: '2026-12-22',
                fields: { status: 'dirty', note: '' },
            },
        ],
    });
    assert.equal(created.status, 200);
    assert.equal(((await created.json()) as { results: { status: string }[] }).results[0]?.status, 'applied');

    const first = await post({
        deviceId: 'phone-housekeeping',
        actor: 'Nomsa',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'note', value: 'Bathroom floor still wet.', baseRev: 1 }],
    });
    const second = await post({
        deviceId: 'phone-front-desk',
        actor: 'Thabo',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId, field: 'note', value: 'Late check-out.', baseRev: 1 }],
    });
    assert.equal(((await first.json()) as { results: { status: string }[] }).results[0]?.status, 'applied');
    assert.equal(((await second.json()) as { results: { status: string }[] }).results[0]?.status, 'conflict');

    const conflicts = (await (await fetch(new Request('https://turnover.test/conflicts'))).json()) as { conflicts: unknown[] };
    assert.equal(conflicts.conflicts.length, 1);

    const broken = await fetch(
        new Request('https://turnover.test/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' }),
    );
    assert.equal(broken.status, 400);
});

test('the demo reset route does not exist in the deployed handler', async (t) => {
    const db = await freshDb();
    t.after(async () => {
        await db.close();
    });
    const fetch = handler(db);

    const before = await (await fetch(new Request('https://turnover.test/items'))).json();
    const previous = process.env.TURNOVER_DEMO;
    process.env.TURNOVER_DEMO = '1';
    const answer = await fetch(new Request('https://turnover.test/demo/reset', { method: 'POST' }));
    if (previous === undefined) delete process.env.TURNOVER_DEMO;
    else process.env.TURNOVER_DEMO = previous;

    assert.equal(answer.status, 404, 'a deployed build has no reset button, whatever the environment says');
    const after = await (await fetch(new Request('https://turnover.test/items'))).json();
    assert.deepEqual(after, before, 'and nothing was touched');
});

test('a fresh database is migrated and given the demo rooms before it answers', async (t) => {
    const db = await connectPglite();
    t.after(async () => {
        await db.close();
    });

    const before = await db.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM information_schema.tables WHERE table_name = $1',
        ['work_item'],
    );
    assert.equal(before.rows[0]?.n, '0', 'the database starts empty');

    await prepareDatabase(db);
    const first = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM work_item');
    assert.equal(Number(first.rows[0]?.n), DEMO_ITEMS.length);

    await prepareDatabase(db);
    const second = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM work_item');
    assert.equal(Number(second.rows[0]?.n), DEMO_ITEMS.length, 'a second warm start adds nothing');
});

test('the deployed entry says what is missing instead of falling back to a file database', async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
        await assert.rejects(() => bootstrap({ staticRoot: publicDir }), /DATABASE_URL is not set/);
    } finally {
        if (previous !== undefined) process.env.DATABASE_URL = previous;
    }
});

test('a deployment a lodge actually uses starts with no fictional rooms in it', async (t) => {
    const db = await connectPglite();
    const previous = process.env.TURNOVER_SEED;
    process.env.TURNOVER_SEED = '0';
    t.after(async () => {
        if (previous === undefined) delete process.env.TURNOVER_SEED;
        else process.env.TURNOVER_SEED = previous;
        await db.close();
    });

    await prepareDatabase(db);
    const rooms = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM work_item');
    // A real deployment turned the demo off and still got seven fictional rooms,
    // put back on the current day every morning. Nothing on that board would have
    // been the lodge's.
    assert.equal(Number(rooms.rows[0]?.n), 0, 'no demo rooms on a real deployment');

    const tables = await db.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM information_schema.tables WHERE table_name = 'work_item'",
    );
    assert.equal(tables.rows[0]?.n, '1', 'the schema is still there to be written to');
});
