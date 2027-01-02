import { randomUUID } from 'node:crypto';
import type { Db } from '../db/types.js';
import { canTransition, type FieldKey, type ItemKind } from '../domain/fields.js';
import type { ChangeReason, ChangeRow } from './protocol.js';

export interface PulledChanges {
    changes: ChangeRow[];
    cursor: number;
    hasMore: boolean;
}

export async function pullChanges(db: Db, cursor: number, limit = 200, session = 'shared'): Promise<PulledChanges> {
    const rows = await db.query<{
        seq: string;
        item_id: string;
        field: FieldKey;
        value: unknown;
        rev: number;
        actor: string;
        device_id: string;
        at: Date | string;
        reason: ChangeReason;
    }>(
        `SELECT seq, item_id, field, value, rev, actor, device_id, at, reason
         FROM change WHERE seq > $1 AND session_id = $3 ORDER BY seq LIMIT $2`,
        [cursor, limit + 1, session],
    );

    const hasMore = rows.rows.length > limit;
    const page = hasMore ? rows.rows.slice(0, limit) : rows.rows;
    const changes = page.map((row) => ({
        seq: Number(row.seq),
        itemId: row.item_id,
        field: row.field,
        value: row.value,
        rev: row.rev,
        actor: row.actor,
        deviceId: row.device_id,
        at: new Date(row.at).toISOString(),
        reason: row.reason,
    }));

    return { changes, cursor: changes.length ? changes[changes.length - 1]!.seq : cursor, hasMore };
}

export interface FieldState {
    value: unknown;
    rev: number;
    actor: string;
    updatedAt: string;
}

export interface ItemView {
    id: string;
    kind: ItemKind;
    room: string;
    serviceDate: string;
    updatedAt: string;
    fields: Partial<Record<FieldKey, FieldState>>;
}

interface ItemRow {
    id: string;
    kind: ItemKind;
    room: string;
    service_date: string;
    updated_at: Date | string;
    field: FieldKey | null;
    value: unknown;
    rev: number | null;
    actor: string | null;
    field_updated_at: Date | string | null;
}

function assemble(rows: ItemRow[]): ItemView[] {
    const items = new Map<string, ItemView>();
    for (const row of rows) {
        let item = items.get(row.id);
        if (!item) {
            item = {
                id: row.id,
                kind: row.kind,
                room: row.room,
                serviceDate: row.service_date,
                updatedAt: new Date(row.updated_at).toISOString(),
                fields: {},
            };
            items.set(row.id, item);
        }
        if (row.field && row.rev !== null && row.actor !== null) {
            item.fields[row.field] = {
                value: row.value,
                rev: row.rev,
                actor: row.actor,
                updatedAt: new Date(row.field_updated_at ?? row.updated_at).toISOString(),
            };
        }
    }
    return [...items.values()];
}

const ITEM_SELECT = `
    SELECT i.id, i.kind, i.room, to_char(i.service_date, 'YYYY-MM-DD') AS service_date, i.updated_at,
           f.field, f.value, f.rev, f.actor, f.updated_at AS field_updated_at
    FROM work_item i
    LEFT JOIN work_item_field f ON f.item_id = i.id`;

/**
 * The rooms, or the rooms between two days. A board that asks for a year of rooms
 * every minute is asking the database for a year of rooms every minute; the board
 * asks for the window it can show instead.
 */
export async function listItems(
    db: Db,
    session = 'shared',
    window: { from?: string; to?: string } = {},
): Promise<ItemView[]> {
    const values: unknown[] = [session];
    let where = 'i.deleted_at IS NULL AND i.session_id = $1';
    if (window.from !== undefined) {
        values.push(window.from);
        where += ` AND i.service_date >= $${values.length}`;
    }
    if (window.to !== undefined) {
        values.push(window.to);
        where += ` AND i.service_date <= $${values.length}`;
    }
    const rows = await db.query<ItemRow>(`${ITEM_SELECT} WHERE ${where} ORDER BY i.service_date, i.room, i.kind`, values);
    return assemble(rows.rows);
}

export interface RemovedView {
    id: string;
    kind: ItemKind;
    room: string;
    serviceDate: string;
    /** When it was removed and by whom, from the tombstone itself rather than from a guess. */
    removedAt: string;
    actor: string;
}

/**
 * The rooms removed from a window of days, newest removal first. A room removed by
 * mistake is the desk's problem as much as the phone's, and the board is the screen
 * that is always on: it asks for these so the way back is not only on the phone that
 * happens to be holding the list.
 */
export async function listRemoved(
    db: Db,
    session = 'shared',
    window: { from?: string; to?: string } = {},
): Promise<RemovedView[]> {
    const values: unknown[] = [session];
    let where = 'i.deleted_at IS NOT NULL AND i.session_id = $1';
    if (window.from !== undefined) {
        values.push(window.from);
        where += ` AND i.service_date >= $${values.length}`;
    }
    if (window.to !== undefined) {
        values.push(window.to);
        where += ` AND i.service_date <= $${values.length}`;
    }
    const rows = await db.query<{
        id: string;
        kind: ItemKind;
        room: string;
        service_date: string;
        deleted_at: Date | string;
        actor: string | null;
        at: string | null;
    }>(
        `SELECT i.id, i.kind, i.room, to_char(i.service_date, 'YYYY-MM-DD') AS service_date, i.deleted_at,
                t.actor, t.at
         FROM work_item i
         LEFT JOIN LATERAL (
             SELECT c.actor, c.value ->> 'at' AS at
             FROM change c
             WHERE c.item_id = i.id AND c.field = 'record' AND c.value ->> 'deleted' = 'true'
             ORDER BY c.seq DESC
             LIMIT 1
         ) t ON true
         WHERE ${where}
         ORDER BY i.service_date, i.room, i.kind`,
        values,
    );
    return rows.rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        room: row.room,
        serviceDate: row.service_date,
        removedAt:
            row.at ??
            (row.deleted_at instanceof Date ? row.deleted_at.toISOString() : new Date(row.deleted_at).toISOString()),
        actor: row.actor ?? '',
    }));
}

export async function getItem(db: Db, id: string, session = 'shared'): Promise<ItemView | null> {
    const rows = await db.query<ItemRow>(`${ITEM_SELECT} WHERE i.id = $1 AND i.deleted_at IS NULL AND i.session_id = $2`, [
        id,
        session,
    ]);
    return assemble(rows.rows)[0] ?? null;
}

export interface ConflictView {
    id: string;
    itemId: string;
    /** The room the decision is about, and its day. A decision outlives its day. */
    room: string;
    serviceDate: string;
    /** A field, or 'record' when a delete is held against a change made after it. */
    field: FieldKey | 'record';
    mine: unknown;
    theirs: unknown;
    baseRev: number;
    currentRev: number;
    actor: string;
    deviceId: string;
    createdAt: string;
    resolvedAt: string | null;
    resolution: 'mine' | 'theirs' | null;
}

interface ConflictRow {
    id: string;
    item_id: string;
    room?: string;
    service_date?: string;
    field: FieldKey | 'record';
    mine: unknown;
    theirs: unknown;
    base_rev: number;
    current_rev: number;
    actor: string;
    device_id: string;
    created_at: Date | string;
    resolved_at: Date | string | null;
    resolution: 'mine' | 'theirs' | null;
}

function toConflict(row: ConflictRow): ConflictView {
    return {
        id: row.id,
        itemId: row.item_id,
        room: row.room ?? '',
        serviceDate: row.service_date ?? '',
        field: row.field,
        mine: row.mine,
        theirs: row.theirs,
        baseRev: row.base_rev,
        currentRev: row.current_rev,
        actor: row.actor,
        deviceId: row.device_id,
        createdAt: new Date(row.created_at).toISOString(),
        resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
        resolution: row.resolution,
    };
}

export async function listConflicts(db: Db, openOnly = true, session = 'shared'): Promise<ConflictView[]> {
    // The room and its day come with the decision, because a decision is not the
    // board's to hide: one raised on Friday about Friday's rooms is still waiting on
    // Monday, and a screen that only shows today's would never say so.
    const rows = await db.query<ConflictRow>(
        `SELECT c.id, c.item_id, c.field, c.mine, c.theirs, c.base_rev, c.current_rev, c.actor, c.device_id,
                c.created_at, c.resolved_at, c.resolution,
                coalesce(i.room, '') AS room, coalesce(i.service_date::text, '') AS service_date
         FROM conflict c LEFT JOIN work_item i ON i.id = c.item_id
         WHERE c.session_id = $1 ${openOnly ? 'AND c.resolved_at IS NULL' : ''} ORDER BY c.created_at`,
        [session],
    );
    return rows.rows.map(toConflict);
}

export type ResolveOutcome =
    | { status: 'resolved'; conflict: ConflictView }
    | { status: 'not_found' }
    | { status: 'moved'; currentRev: number }
    | { status: 'illegal'; reason: string };

/**
 * A person has seen both values. Taking theirs just closes the conflict; taking
 * mine writes my value as a new change, and only while the field still sits at
 * the version the conflict recorded. If it moved again, the resolution is
 * refused and the conflict is brought up to date with what the field now holds,
 * so the next decision is made against the truth rather than a version nobody
 * can see. A status change that the rules forbid is refused for the same reason
 * an ordinary write would be: the resolution path is not a way around them.
 */
export async function resolveConflict(
    db: Db,
    args: { conflictId: string; resolution: 'mine' | 'theirs'; actor: string; deviceId: string; session: string },
): Promise<ResolveOutcome> {
    return db.transaction(async (tx) => {
        // Scoped to the caller's set of rooms. An id is a name, not a key: on the
        // public demo every visitor's rooms carry their own conflicts, and a
        // visitor who held another's id would otherwise be able to settle it.
        const found = await tx.query<ConflictRow & { op_id: string; session_id: string }>(
            `SELECT id, item_id, field, mine, theirs, base_rev, current_rev, actor, device_id, created_at, resolved_at, resolution, op_id, session_id
             FROM conflict WHERE id = $1 AND session_id = $2 FOR UPDATE`,
            [args.conflictId, args.session],
        );
        const conflict = found.rows[0];
        if (!conflict) return { status: 'not_found' };
        if (conflict.resolved_at) return { status: 'resolved', conflict: toConflict(conflict) };

        if (conflict.field === 'record') {
            return resolveDelete(tx, conflict, args);
        }
        const session = conflict.session_id;

        if (args.resolution === 'mine') {
            const current = await tx.query<{ rev: number; value: unknown }>(
                `SELECT rev, value FROM work_item_field WHERE item_id = $1 AND field = $2 FOR UPDATE`,
                [conflict.item_id, conflict.field],
            );
            const row = current.rows[0];
            if (!row || row.rev !== conflict.current_rev) {
                if (row) {
                    await tx.query(
                        `UPDATE conflict SET theirs = $2::jsonb, current_rev = $3, created_at = now()
                         WHERE id = $1 AND resolved_at IS NULL`,
                        [args.conflictId, JSON.stringify(row.value), row.rev],
                    );
                }
                return { status: 'moved', currentRev: row?.rev ?? 0 };
            }
            if (conflict.field === 'status') {
                const item = await tx.query<{ kind: ItemKind }>('SELECT kind FROM work_item WHERE id = $1', [conflict.item_id]);
                const kind = item.rows[0]?.kind;
                if (kind && !canTransition(kind, String(row.value), String(conflict.mine))) {
                    return { status: 'illegal', reason: `status cannot move from ${String(row.value)} to ${String(conflict.mine)}` };
                }
            }
            const updated = await tx.query<{ rev: number }>(
                `UPDATE work_item_field SET value = $3::jsonb, rev = rev + 1, actor = $4, updated_at = now()
                 WHERE item_id = $1 AND field = $2 RETURNING rev`,
                [conflict.item_id, conflict.field, JSON.stringify(conflict.mine), args.actor],
            );
            await tx.query(
                `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id, reason)
                 VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9)`,
                [
                    conflict.item_id,
                    conflict.field,
                    JSON.stringify(conflict.mine),
                    updated.rows[0]?.rev ?? row.rev + 1,
                    args.actor,
                    args.deviceId,
                    randomUUID(),
                    session,
                    'took',
                ],
            );
            await tx.query('UPDATE work_item SET updated_at = now() WHERE id = $1', [conflict.item_id]);
        } else {
            // Keeping what the server holds is still a decision, and the phone that
            // wrote the other value has it on its own screen. A change is how that
            // phone hears about it: without one, it shows its own note until somebody
            // reloads, and the room reads two ways at once.
            const kept = await tx.query<{ rev: number; value: unknown }>(
                'SELECT rev, value FROM work_item_field WHERE item_id = $1 AND field = $2',
                [conflict.item_id, conflict.field],
            );
            const row = kept.rows[0];
            if (row) {
                await tx.query(
                    `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id, reason)
                     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9)`,
                    [
                        conflict.item_id,
                        conflict.field,
                        JSON.stringify(row.value),
                        row.rev,
                        args.actor,
                        args.deviceId,
                        randomUUID(),
                        session,
                        'kept',
                    ],
                );
            }
        }

        const closed = await tx.query<ConflictRow>(
            `UPDATE conflict SET resolved_at = now(), resolution = $2 WHERE id = $1
             RETURNING id, item_id, field, mine, theirs, base_rev, current_rev, actor, device_id, created_at, resolved_at, resolution`,
            [args.conflictId, args.resolution],
        );
        const row = closed.rows[0];
        if (!row) throw new Error('conflict disappeared while resolving');
        return { status: 'resolved', conflict: toConflict(row) };
    });
}

interface DeleteSide {
    changed?: { field: FieldKey; rev: number }[];
    base?: Record<string, number>;
}

/**
 * A delete held against changes made after the phone last looked. Taking the
 * delete closes every decision on the room and writes the tombstone; keeping the
 * room just closes the conflict. Either way the field versions must still be the
 * ones the card showed, otherwise the decision is refused and the card is
 * refreshed: a person should decide against what is there now.
 */
async function resolveDelete(
    tx: Db,
    conflict: ConflictRow & { session_id: string },
    args: { conflictId: string; resolution: 'mine' | 'theirs'; actor: string; deviceId: string },
): Promise<ResolveOutcome> {
    const theirs = (conflict.theirs ?? {}) as DeleteSide;
    const base = theirs.base ?? {};
    const current = await tx.query<{ field: FieldKey; rev: number; actor: string; updated_at: Date | string }>(
        'SELECT field, rev, actor, updated_at FROM work_item_field WHERE item_id = $1 FOR UPDATE',
        [conflict.item_id],
    );
    const movedNow = current.rows
        .filter((row) => row.rev !== (base[row.field] ?? 0))
        .map((row) => ({ field: row.field, rev: row.rev }));
    const signature = (list: { field: FieldKey; rev: number }[]) =>
        JSON.stringify([...list].sort((left, right) => left.field.localeCompare(right.field)).map((entry) => [entry.field, entry.rev]));
    if (signature(movedNow) !== signature(theirs.changed ?? [])) {
        await tx.query(
            `UPDATE conflict SET theirs = $2::jsonb, created_at = now() WHERE id = $1 AND resolved_at IS NULL`,
            [args.conflictId, JSON.stringify({ changed: movedNow, base })],
        );
        return { status: 'moved', currentRev: movedNow.length };
    }

    if (args.resolution === 'mine') {
        const named = await tx.query<{ room: string; kind: ItemKind; service_date: Date | string }>(
            'SELECT room, kind, service_date FROM work_item WHERE id = $1',
            [conflict.item_id],
        );
        await tx.query('UPDATE work_item SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL', [
            conflict.item_id,
        ]);
        await tx.query(
            `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id)
             VALUES ($1, 'record', $2::jsonb, 0, $3, $4, $5, $6)`,
            [
                conflict.item_id,
                JSON.stringify({
                    deleted: true,
                    room: named.rows[0]?.room ?? '',
                    kind: named.rows[0]?.kind ?? '',
                    serviceDate:
                        named.rows[0]?.service_date === undefined
                            ? undefined
                            : named.rows[0].service_date instanceof Date
                              ? named.rows[0].service_date.toISOString().slice(0, 10)
                              : String(named.rows[0].service_date).slice(0, 10),
                    at: new Date().toISOString(),
                }),
                args.actor,
                args.deviceId,
                randomUUID(),
                conflict.session_id,
            ],
        );
        await tx.query(
            `UPDATE conflict SET resolved_at = now(), resolution = 'theirs' WHERE item_id = $1 AND resolved_at IS NULL AND id <> $2`,
            [conflict.item_id, args.conflictId],
        );
    }

    const closed = await tx.query<ConflictRow>(
        `UPDATE conflict SET resolved_at = now(), resolution = $2 WHERE id = $1
         RETURNING id, item_id, field, mine, theirs, base_rev, current_rev, actor, device_id, created_at, resolved_at, resolution`,
        [args.conflictId, args.resolution],
    );
    const row = closed.rows[0];
    if (!row) throw new Error('conflict disappeared while resolving');
    return { status: 'resolved', conflict: toConflict(row) };
}
