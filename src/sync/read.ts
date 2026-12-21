import { randomUUID } from 'node:crypto';
import type { Db } from '../db/types.js';
import { canTransition, type FieldKey, type ItemKind } from '../domain/fields.js';
import type { ChangeRow } from './protocol.js';

export interface PulledChanges {
    changes: ChangeRow[];
    cursor: number;
    hasMore: boolean;
}

export async function pullChanges(db: Db, cursor: number, limit = 200): Promise<PulledChanges> {
    const rows = await db.query<{
        seq: string;
        item_id: string;
        field: FieldKey;
        value: unknown;
        rev: number;
        actor: string;
        device_id: string;
        at: Date | string;
    }>(
        `SELECT seq, item_id, field, value, rev, actor, device_id, at
         FROM change WHERE seq > $1 ORDER BY seq LIMIT $2`,
        [cursor, limit + 1],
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

export async function listItems(db: Db): Promise<ItemView[]> {
    const rows = await db.query<ItemRow>(`${ITEM_SELECT} ORDER BY i.service_date, i.room, i.kind`);
    return assemble(rows.rows);
}

export async function getItem(db: Db, id: string): Promise<ItemView | null> {
    const rows = await db.query<ItemRow>(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
    return assemble(rows.rows)[0] ?? null;
}

export interface ConflictView {
    id: string;
    itemId: string;
    field: FieldKey;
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
    field: FieldKey;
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

export async function listConflicts(db: Db, openOnly = true): Promise<ConflictView[]> {
    const rows = await db.query<ConflictRow>(
        `SELECT id, item_id, field, mine, theirs, base_rev, current_rev, actor, device_id, created_at, resolved_at, resolution
         FROM conflict ${openOnly ? 'WHERE resolved_at IS NULL' : ''} ORDER BY created_at`,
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
    args: { conflictId: string; resolution: 'mine' | 'theirs'; actor: string; deviceId: string },
): Promise<ResolveOutcome> {
    return db.transaction(async (tx) => {
        const found = await tx.query<ConflictRow & { op_id: string }>(
            `SELECT id, item_id, field, mine, theirs, base_rev, current_rev, actor, device_id, created_at, resolved_at, resolution, op_id
             FROM conflict WHERE id = $1 FOR UPDATE`,
            [args.conflictId],
        );
        const conflict = found.rows[0];
        if (!conflict) return { status: 'not_found' };
        if (conflict.resolved_at) return { status: 'resolved', conflict: toConflict(conflict) };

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
                `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id)
                 VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)`,
                [
                    conflict.item_id,
                    conflict.field,
                    JSON.stringify(conflict.mine),
                    updated.rows[0]?.rev ?? row.rev + 1,
                    args.actor,
                    args.deviceId,
                    randomUUID(),
                ],
            );
            await tx.query('UPDATE work_item SET updated_at = now() WHERE id = $1', [conflict.item_id]);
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
