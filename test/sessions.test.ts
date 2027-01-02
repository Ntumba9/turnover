import assert from 'node:assert/strict';
import test from 'node:test';
import { createFetchHandler } from '../src/http/handler.js';
import { freshDb } from './helpers.js';

const ALPHA = { 'x-demo-session': 'visitor-alpha' };
const BETA = { 'x-demo-session': 'visitor-beta' };

interface ItemsBody {
    items: { id: string; room: string; fields: Record<string, { value: unknown; rev: number }> }[];
}

/** The deployed shape: a public demo, where each visitor gets their own rooms. */
function publicDemo(db: Awaited<ReturnType<typeof freshDb>>) {
    const handler = createFetchHandler({ db, demo: false, publicDemo: true });
    return (path: string, init: RequestInit = {}) => handler(new Request(`https://turnover.test${path}`, init));
}

async function items(call: ReturnType<typeof publicDemo>, headers: Record<string, string>): Promise<ItemsBody> {
    const response = await call('/items', { headers });
    assert.equal(response.status, 200);
    return (await response.json()) as ItemsBody;
}

test('two visitors to the demo get their own rooms', async (t) => {
    const db = await freshDb();
    const call = publicDemo(db);
    t.after(async () => {
        await db.close();
    });

    const alpha = await items(call, ALPHA);
    const beta = await items(call, BETA);
    assert.equal(alpha.items.length, 7, 'a visitor is given the demo rooms');
    assert.equal(beta.items.length, 7);
    const alphaIds = new Set(alpha.items.map((item) => item.id));
    assert.ok(
        beta.items.every((item) => !alphaIds.has(item.id)),
        'two visitors never share a row',
    );

    // Alpha writes a note on a room. Beta must not see it.
    const room = alpha.items[0]!;
    const moved = await call('/sync', {
        method: 'POST',
        headers: { ...ALPHA, 'content-type': 'application/json' },
        body: JSON.stringify({
            deviceId: 'alpha-phone',
            actor: 'Alpha',
            ops: [
                {
                    type: 'set',
                    opId: crypto.randomUUID(),
                    itemId: room.id,
                    field: 'note',
                    value: 'Alpha was here.',
                    baseRev: room.fields.note?.rev ?? 0,
                },
            ],
            cursor: 0,
        }),
    });
    assert.equal(moved.status, 200);

    const betaAgain = await items(call, BETA);
    const betaRoom = betaAgain.items.find((item) => item.id !== room.id && item.room === room.room);
    assert.ok(betaRoom, 'beta still has the room it was given');
    assert.notEqual(betaRoom.fields.note?.value, 'Alpha was here.', "beta does not see alpha's change");

    // Alpha's own pull brings its change back, and only its own.
    const pull = await call('/sync', {
        method: 'POST',
        headers: { ...ALPHA, 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: 'alpha-phone', actor: 'Alpha', ops: [], cursor: 0 }),
    });
    const pulled = (await pull.json()) as { changes: { itemId: string }[] };
    assert.ok(
        pulled.changes.every((change) => alphaIds.has(change.itemId)),
        "a pull carries only that visitor's changes",
    );

    // The board sends no session, so it reads the shared set: nothing a visitor did
    // is in it. It is empty here because a test database starts without the seeded
    // rooms, which is the point.
    const board = await items(call, {});
    assert.ok(
        board.items.every((item) => !alphaIds.has(item.id)),
        'the board is not mixed with a visitor',
    );
});

test('a session name that is not a plain name is refused', async (t) => {
    const db = await freshDb();
    const call = publicDemo(db);
    t.after(async () => {
        await db.close();
    });

    for (const bad of ['has space', "quote'", '../etc', 'a'.repeat(65)]) {
        const response = await call('/items', { headers: { 'x-demo-session': bad } });
        assert.equal(response.status, 400, `refused: ${bad}`);
    }
    const good = await call('/items', { headers: { 'x-demo-session': 'ok-name_1' } });
    assert.equal(good.status, 200);
});

test('a deployment that is not a public demo ignores the session header', async (t) => {
    const db = await freshDb();
    const handler = createFetchHandler({ db, demo: false });
    const call = (path: string, init: RequestInit = {}) => handler(new Request(`https://turnover.test${path}`, init));
    t.after(async () => {
        await db.close();
    });

    const response = await call('/health');
    const health = (await response.json()) as { publicDemo: boolean };
    assert.equal(health.publicDemo, false);

    const withHeader = await call('/items', { headers: ALPHA });
    assert.equal(withHeader.status, 200, 'the header is ignored rather than refused');
    const body = (await withHeader.json()) as ItemsBody;
    assert.deepEqual(body.items, [], 'a real deployment keeps one shared set of rooms');
});

test('a visitor can put their own rooms back, and only theirs', async (t) => {
    const db = await freshDb();
    const call = publicDemo(db);
    t.after(async () => {
        await db.close();
    });

    const alpha = await items(call, ALPHA);
    const beta = await items(call, BETA);
    const alphaRoom = alpha.items[0]!;
    await call('/sync', {
        method: 'POST',
        headers: { ...ALPHA, 'content-type': 'application/json' },
        body: JSON.stringify({
            deviceId: 'alpha-phone',
            actor: 'Alpha',
            ops: [
                {
                    type: 'set',
                    opId: crypto.randomUUID(),
                    itemId: alphaRoom.id,
                    field: 'note',
                    value: 'Alpha was here.',
                    baseRev: alphaRoom.fields.note?.rev ?? 0,
                },
            ],
            cursor: 0,
        }),
    });

    const reset = await call('/session/reset', { method: 'POST', headers: ALPHA });
    assert.equal(reset.status, 200);
    assert.equal(((await reset.json()) as { seeded: number }).seeded, 7, 'seven fresh rooms');

    const after = await items(call, ALPHA);
    assert.equal(after.items.length, 7);
    assert.ok(
        after.items.every((item) => item.id !== alphaRoom.id),
        'the rooms are new rows, not the old ones emptied',
    );
    assert.ok(
        after.items.every((item) => item.fields.note?.value !== 'Alpha was here.'),
        'the note is gone with them',
    );

    // Beta was not touched by alpha starting again.
    const betaAfter = await items(call, BETA);
    assert.deepEqual(
        betaAfter.items.map((item) => item.id),
        beta.items.map((item) => item.id),
        "one visitor starting again leaves another's rooms alone",
    );

    // A deployment that is not a public demo has no such route.
    const privateHandler = createFetchHandler({ db, demo: false });
    const refused = await privateHandler(new Request('https://turnover.test/session/reset', { method: 'POST' }));
    assert.equal(refused.status, 404);
});

test("a visitor cannot settle a decision in another visitor's rooms", async (t) => {
    const db = await freshDb();
    const call = publicDemo(db);
    t.after(async () => {
        await db.close();
    });

    const alpha = await items(call, ALPHA);
    const room = alpha.items[0]!;
    // A write against a version that is not the one on the server is held as a
    // decision, which is how a conflict comes about without any special route.
    const clash = await call('/sync', {
        method: 'POST',
        headers: { ...ALPHA, 'content-type': 'application/json' },
        body: JSON.stringify({
            deviceId: 'alpha-phone',
            actor: 'Alpha',
            ops: [
                {
                    type: 'set',
                    opId: crypto.randomUUID(),
                    itemId: room.id,
                    field: 'note',
                    value: 'Alpha wrote this.',
                    baseRev: (room.fields.note?.rev ?? 0) + 99,
                },
            ],
            cursor: 0,
        }),
    });
    const answered = (await clash.json()) as { results: { status: string; conflictId?: string }[] };
    const conflictId = answered.results.find((result) => result.status === 'conflict')?.conflictId;
    assert.ok(conflictId, 'alpha has a decision waiting');

    // Beta holds the id. That is not enough: the decision is not beta's to make.
    const stolen = await call(`/conflicts/${conflictId}/resolve`, {
        method: 'POST',
        headers: { ...BETA, 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'mine', actor: 'Beta', deviceId: 'beta-phone' }),
    });
    assert.equal(stolen.status, 404, "another visitor's decision cannot be settled");

    // Alpha can, and it closes.
    const own = await call(`/conflicts/${conflictId}/resolve`, {
        method: 'POST',
        headers: { ...ALPHA, 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: 'mine', actor: 'Alpha', deviceId: 'alpha-phone' }),
    });
    assert.equal(own.status, 200);
});

test('a room\'s record belongs to the visitor whose set it is, even with the same room and day', async (t) => {
    const db = await freshDb();
    const call = publicDemo(db);
    t.after(async () => {
        await db.close();
    });

    const post = (headers: Record<string, string>, body: unknown) =>
        call('/sync', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const make = async (headers: Record<string, string>, room: string) => {
        const itemId = crypto.randomUUID();
        const created = await post(headers, {
            deviceId: 'phone-front-desk',
            actor: 'Front desk',
            ops: [{ type: 'create', opId: crypto.randomUUID(), itemId, kind: 'housekeeping', room, serviceDate: '2027-01-02', fields: { status: 'dirty' } }],
        });
        assert.equal(created.status, 200);
        return itemId;
    };

    const alphaRoom = await make(ALPHA, 'Room 9');
    const betaRoom = await make(BETA, 'Room 9');
    await post(BETA, {
        deviceId: 'phone-front-desk',
        actor: 'A visitor in another browser',
        ops: [{ type: 'set', opId: crypto.randomUUID(), itemId: betaRoom, field: 'note', value: 'Beta wrote this', baseRev: 0 }],
    });

    const alphaHistory = await call(`/items/${alphaRoom}/history`, { headers: ALPHA });
    assert.equal(alphaHistory.status, 200);
    const alphaText = JSON.stringify(await alphaHistory.json());
    assert.ok(!alphaText.includes('Beta wrote this'), 'one visitor cannot read another visitor\'s note');
    assert.ok(!alphaText.includes('A visitor in another browser'));

    const betaHistory = await call(`/items/${betaRoom}/history`, { headers: BETA });
    const betaText = JSON.stringify(await betaHistory.json());
    assert.ok(betaText.includes('Beta wrote this'), 'the visitor who wrote it still sees it');

    // And a room id from another visitor's set is not a room here at all.
    const peek = await call(`/items/${betaRoom}/history`, { headers: ALPHA });
    assert.equal(peek.status, 404);
    const peekItem = await call(`/items/${betaRoom}`, { headers: ALPHA });
    assert.equal(peekItem.status, 404);
});
