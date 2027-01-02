import { connectPglite } from '../src/db/pglite.js';
import { migrate } from '../src/db/migrate.js';
import type { Db } from '../src/db/types.js';
import type { CreateOp, SetOp } from '../src/sync/protocol.js';

/**
 * An empty database for one test.
 *
 * One Postgres per test is the honest way to read these tests, and it is what they
 * used to do. But each in-memory instance holds about 440MB that never comes back
 * to the operating system, so a file of eight tests peaked near the machine's
 * memory and the test runner was killed partway through. One instance per process,
 * emptied between tests, gives every test the same empty database for a fraction of
 * the memory. `close()` is a no-op for the same reason: closing it would take the
 * database away from the next test in the file.
 */
let shared: Db | null = null;
const EMPTY = 'TRUNCATE conflict, change, operation, photo, work_item_field, work_item RESTART IDENTITY CASCADE';

export async function freshDb(): Promise<Db> {
    if (shared === null) {
        const opened = await connectPglite();
        await migrate(opened);
        shared = opened;
    }
    await shared.exec(EMPTY);
    return {
        query: (sql, params) => shared!.query(sql, params),
        exec: (sql) => shared!.exec(sql),
        transaction: (fn) => shared!.transaction(fn),
        // The next test wants the database this one was using.
        close: async () => undefined,
    };
}

export function createItem(itemId: string, fields: CreateOp['fields'] = { status: 'dirty' }): CreateOp {
    return {
        type: 'create',
        opId: crypto.randomUUID(),
        itemId,
        kind: 'housekeeping',
        room: 'Room 4',
        serviceDate: '2026-12-21',
        fields,
        clientTs: '2026-12-20T06:00:00.000Z',
    };
}

export function setField(
    itemId: string,
    field: SetOp['field'],
    value: unknown,
    baseRev: number,
): SetOp {
    return {
        type: 'set',
        opId: crypto.randomUUID(),
        itemId,
        field,
        value,
        baseRev,
        clientTs: '2026-12-20T06:01:00.000Z',
    };
}

export async function count(db: Db, table: string): Promise<number> {
    const result = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
    return Number(result.rows[0]?.n ?? 0);
}
