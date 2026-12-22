import assert from 'node:assert/strict';
import test from 'node:test';
import { seedDemo } from '../src/demo/seed.js';
import { startServer } from '../src/dev-server.js';
import { freshDb } from './helpers.js';

test('a pull longer than one page reports more and continues from its cursor', async (t) => {
    const db = await freshDb();
    await seedDemo(db);
    const server = await startServer(db, 0);
    t.after(async () => {
        await server.close();
        await db.close();
    });

    // The seeded rooms already hold more changes than one small page.
    const everything = (await (await fetch(`${server.url}/changes?cursor=0&limit=500`)).json()) as {
        changes: { seq: number }[];
        cursor: number;
        hasMore: boolean;
    };
    assert.ok(everything.changes.length > 10, 'the seed leaves enough changes to page through');
    assert.equal(everything.hasMore, false);

    const walked: { seq: number }[] = [];
    let cursor = 0;
    let pages = 0;
    for (;;) {
        const page = (await (await fetch(`${server.url}/changes?cursor=${cursor}&limit=5`)).json()) as {
            changes: { seq: number }[];
            cursor: number;
            hasMore: boolean;
        };
        pages += 1;
        if (page.changes.length > 0) {
            assert.ok(page.changes.length <= 5, 'a page never exceeds the limit asked for');
            assert.equal(page.cursor, page.changes[page.changes.length - 1]?.seq, 'the cursor is the last change delivered');
        }
        walked.push(...page.changes);
        cursor = page.cursor;
        if (!page.hasMore) break;
        assert.ok(pages < 50, 'paging terminates');
    }

    assert.ok(pages > 1, 'the pull needed more than one page');
    assert.deepEqual(
        walked.map((change) => change.seq),
        everything.changes.map((change) => change.seq),
        'paging delivers every change once, in order, and nothing else',
    );
    assert.equal(cursor, everything.cursor);
});
