import { connectPglite } from '../src/db/pglite.js';
import { migrate } from '../src/db/migrate.js';
import type { Db } from '../src/db/types.js';
import type { CreateOp, SetOp } from '../src/sync/protocol.js';

export async function freshDb(): Promise<Db> {
    const db = await connectPglite();
    await migrate(db);
    return db;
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
