import type { Db } from '../db/types.js';
import { applyBatch } from '../sync/apply.js';
import type { FieldKey, ItemKind } from '../domain/fields.js';
import type { Op } from '../sync/protocol.js';

export interface DemoItem {
    id: string;
    kind: ItemKind;
    room: string;
    status: string;
    assignee: string | null;
    priority?: 'low' | 'normal' | 'urgent';
    note: string;
}

/**
 * Fixed ids, so a reset puts the same rooms back instead of a second set. A
 * phone that is open during a reset therefore converges on the seeded rooms
 * instead of keeping the old ones alongside new ones.
 */
export const DEMO_ITEMS: DemoItem[] = [
    {
        id: '11111111-1111-4111-8111-111111111101',
        kind: 'housekeeping',
        room: 'Room 1',
        status: 'ready',
        assignee: 'Nomsa',
        note: 'Two guests, breakfast at 6.',
    },
    {
        id: '11111111-1111-4111-8111-111111111102',
        kind: 'housekeeping',
        room: 'Room 2',
        status: 'dirty',
        assignee: 'Lerato',
        note: '',
    },
    {
        id: '11111111-1111-4111-8111-111111111103',
        kind: 'housekeeping',
        room: 'Room 3',
        status: 'cleaning',
        assignee: 'Nomsa',
        note: 'Carpet needs the vacuum.',
    },
    {
        id: '11111111-1111-4111-8111-111111111104',
        kind: 'housekeeping',
        room: 'Room 4',
        status: 'dirty',
        assignee: 'Nomsa',
        note: '',
    },
    {
        id: '11111111-1111-4111-8111-111111111105',
        kind: 'housekeeping',
        room: 'Room 5',
        status: 'inspected',
        assignee: 'Lerato',
        note: '',
    },
    {
        id: '11111111-1111-4111-8111-111111111106',
        kind: 'housekeeping',
        room: 'Room 6',
        status: 'dirty',
        assignee: null,
        note: 'Guest checked out early.',
    },
    {
        id: '11111111-1111-4111-8111-111111111201',
        kind: 'maintenance',
        room: 'Room 2',
        status: 'open',
        assignee: null,
        priority: 'normal',
        note: 'Air conditioner rattles at night.',
    },
];

/**
 * The day the property is on, in the lodge's own timezone.
 *
 * The rooms are seeded onto this day, and the deployed function runs in UTC. At
 * one in the morning in Johannesburg UTC is still yesterday, so a demo seeded
 * from the server's clock puts the rooms on a day the phone does not call today:
 * the housekeeper opens the app and finds her rooms under yesterday and an empty
 * list under Today.
 */
const LODGE_TIMEZONE = process.env.TURNOVER_TZ ?? 'Africa/Johannesburg';

export function dayIn(now: Date, timeZone: string): string {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(now);
    const part = (type: string): string => parts.find((entry) => entry.type === type)?.value ?? '';
    return `${part('year')}-${part('month')}-${part('day')}`;
}

export function today(): string {
    return dayIn(new Date(), LODGE_TIMEZONE);
}

function createOp(item: DemoItem, serviceDate: string): Op {
    const fields: Partial<Record<FieldKey, unknown>> = {
        status: item.status,
        assignee: item.assignee,
        note: item.note,
    };
    if (item.priority) fields.priority = item.priority;
    return {
        type: 'create',
        opId: crypto.randomUUID(),
        itemId: item.id,
        kind: item.kind,
        room: item.room,
        serviceDate,
        fields,
        clientTs: new Date().toISOString(),
    };
}

async function insertDemo(db: Db, session = 'shared'): Promise<number> {
    const serviceDate = today();
    const response = await applyBatch(
        db,
        {
            deviceId: 'front-desk-demo',
            actor: 'Front desk',
            ops: DEMO_ITEMS.map((item) => createOp(item, serviceDate)),
        },
        session,
    );
    return response.results.filter((result) => result.status === 'applied').length;
}

/**
 * A visitor to the open demo gets their own copy of the rooms, with ids of their
 * own so two people cannot land on the same row. Seeding twice is harmless: a
 * session that already has rooms is left alone.
 */
export async function seedSession(db: Db, session: string): Promise<number> {
    if (session === 'shared') return seedDemo(db);
    const existing = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM work_item WHERE session_id = $1', [
        session,
    ]);
    if (Number(existing.rows[0]?.n ?? 0) > 0) return 0;
    return insertSession(db, session);
}

/** The same rooms, under ids that belong to one session. */
async function insertSession(db: Db, session: string): Promise<number> {
    const serviceDate = today();
    const response = await applyBatch(
        db,
        {
            deviceId: 'front-desk-demo',
            actor: 'Front desk',
            ops: DEMO_ITEMS.map((item) => createOp({ ...item, id: crypto.randomUUID() }, serviceDate)),
        },
        session,
    );
    return response.results.filter((result) => result.status === 'applied').length;
}

/**
 * The shared set, brought up to today.
 *
 * A demo that has been up since Tuesday still holds Tuesday's rooms, and the board
 * shows one day, so a board pointed at a deployment a week old shows nothing at all.
 * The shared set is the demo's shop window: when its newest day is behind today, the
 * same rooms are put on today's list, with ids of their own, and the old rows stay
 * behind as history. Nothing else is touched, and a phone holding Tuesday's rooms
 * simply sees today's arrive on its next pull.
 */
export async function seedDemo(db: Db): Promise<number> {
    const existing = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM work_item');
    if (Number(existing.rows[0]?.n ?? 0) === 0) return insertDemo(db);
    const newest = await db.query<{ day: string | null }>(
        `SELECT to_char(max(service_date), 'YYYY-MM-DD') AS day FROM work_item WHERE session_id = 'shared' AND deleted_at IS NULL`,
    );
    if (newest.rows[0]?.day === today()) return 0;
    // Fresh ids, because the fixed ones belong to the day the demo started.
    return insertSession(db, 'shared');
}

/**
 * Puts one visitor's rooms back to how they started. Only that set is touched:
 * the change sequence keeps running, so a phone that is open elsewhere is not
 * confused about which changes it has seen.
 */
export async function resetSession(db: Db, session: string): Promise<number> {
    if (session === 'shared') return resetDemo(db);
    await db.transaction(async (tx) => {
        await tx.query('DELETE FROM conflict WHERE session_id = $1', [session]);
        await tx.query('DELETE FROM change WHERE session_id = $1', [session]);
        await tx.query('DELETE FROM work_item WHERE session_id = $1', [session]);
    });
    return insertSession(db, session);
}

/** Wipes the demo tables and seeds again, keeping the change sequence running so phones stay in step. */
export async function resetDemo(db: Db): Promise<number> {
    await db.transaction(async (tx) => {
        await tx.query('TRUNCATE conflict, change, operation, work_item_field, work_item');
    });
    return insertDemo(db);
}
