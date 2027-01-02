import type { Db } from '../db/types.js';
import {
    canTransition,
    isFieldKey,
    isIsoDate,
    isItemKind,
    isUuid,
    validateField,
    type FieldKey,
    type ItemKind,
} from '../domain/fields.js';
import { MAX_ROOMS_PER_SESSION } from '../domain/limits.js';
import { pullChanges } from './read.js';
import type { CreateOp, DeleteOp, Op, OpResult, RestoreOp, SetOp, SyncRequest, SyncResponse } from './protocol.js';

interface Who {
    deviceId: string;
    actor: string;
    /** Which set of rooms this write belongs to. The shared board's set unless a demo visitor has their own. */
    session: string;
}

/**
 * Applies a batch of operations. Each operation gets its own transaction, so a
 * rejected or conflicting operation never rolls back the rest of the batch.
 */
export async function applyBatch(db: Db, request: SyncRequest, session = 'shared'): Promise<SyncResponse> {
    const who: Who = { deviceId: request.deviceId, actor: request.actor, session };
    const results: OpResult[] = [];
    for (const op of request.ops) {
        results.push(await db.transaction((tx) => applyOne(tx, op, who)));
    }
    const pulled = await pullChanges(db, request.cursor ?? 0, 200, session);
    return { results, changes: pulled.changes, cursor: pulled.cursor, hasMore: pulled.hasMore };
}

function reject(op: Op, reason: string): OpResult {
    return { opId: op.opId, status: 'rejected', itemId: op.itemId, reason };
}

function shapeProblem(op: Op): string | null {
    if (!isUuid(op.opId)) return 'opId must be a uuid';
    if (!isUuid(op.itemId)) return 'itemId must be a uuid';
    if (op.type === 'create') {
        if (!isItemKind(op.kind)) return 'unknown item kind';
        if (typeof op.room !== 'string' || op.room.trim().length === 0 || op.room.length > 40) {
            return 'room must be 1 to 40 characters';
        }
        if (!isIsoDate(op.serviceDate)) return 'serviceDate must be YYYY-MM-DD';
        if (!op.fields || typeof op.fields !== 'object') return 'fields must be an object';
        return null;
    }
    if (op.type === 'set') {
        if (!isFieldKey(op.field)) return 'unknown field';
        if (!Number.isInteger(op.baseRev) || op.baseRev < 0) return 'baseRev must be a non-negative integer';
        return null;
    }
    if (op.type === 'restore') return null;
    if (op.type === 'delete') {
        if (!op.base || typeof op.base !== 'object' || Array.isArray(op.base)) return 'base must be an object of field versions';
        for (const [field, rev] of Object.entries(op.base)) {
            if (!isFieldKey(field)) return `unknown field ${field} in base`;
            if (!Number.isInteger(rev) || (rev as number) < 0) return 'base versions must be non-negative integers';
        }
        return null;
    }
    return 'unknown operation type';
}

/**
 * One operation, exactly once. The operation row is claimed by its primary key
 * before anything is applied; a replay finds the stored result and returns it.
 */
async function applyOne(tx: Db, op: Op, who: Who): Promise<OpResult> {
    if (isUuid(op.opId)) {
        const existing = await tx.query<{ result: OpResult }>('SELECT result FROM operation WHERE op_id = $1', [op.opId]);
        const prior = existing.rows[0];
        if (prior) return prior.result;
    }

    const problem = shapeProblem(op);
    if (problem) return reject(op, problem);

    const claimed = await tx.query(
        `INSERT INTO operation (op_id, device_id, actor, type, item_id, field, base_rev, client_ts, result)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'null'::jsonb)
         ON CONFLICT (op_id) DO NOTHING
         RETURNING op_id`,
        [
            op.opId,
            who.deviceId,
            who.actor,
            op.type,
            op.itemId,
            op.type === 'set' ? op.field : null,
            op.type === 'set' ? op.baseRev : null,
            op.clientTs ?? null,
        ],
    );
    if (claimed.rows.length === 0) {
        // Another request claimed this id and committed while we waited.
        const raced = await tx.query<{ result: OpResult }>('SELECT result FROM operation WHERE op_id = $1', [op.opId]);
        const row = raced.rows[0];
        if (!row) throw new Error(`operation ${op.opId} is claimed but has no result`);
        return row.result;
    }

    const result =
        op.type === 'create'
            ? await applyCreate(tx, op, who)
            : op.type === 'set'
              ? await applySet(tx, op, who)
              : op.type === 'delete'
                ? await applyDelete(tx, op, who)
                : await applyRestore(tx, op, who);
    await tx.query('UPDATE operation SET outcome = $2, result = $3::jsonb WHERE op_id = $1', [
        op.opId,
        result.status,
        JSON.stringify(result),
    ]);
    return result;
}

async function applyCreate(tx: Db, op: CreateOp, who: Who): Promise<OpResult> {
    const fields = op.fields ?? {};
    if (!('status' in fields)) return reject(op, 'a new item needs a status');
    for (const [field, value] of Object.entries(fields)) {
        if (!isFieldKey(field)) return reject(op, `unknown field ${field}`);
        const check = validateField(op.kind, field, value);
        if (!check.ok) return reject(op, check.reason);
    }

    // A public demo with no login still has to stay a demo: one set of rooms is
    // capped, so a script cannot fill the database through the create path.
    const used = await tx.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM work_item WHERE session_id = $1',
        [who.session],
    );
    if (Number(used.rows[0]?.count ?? 0) >= MAX_ROOMS_PER_SESSION) {
        return reject(op, `this set of rooms has reached its limit of ${MAX_ROOMS_PER_SESSION}`);
    }

    // The phone refuses a room it already has, but two phones can add the same
    // room at the same time and never see each other's. The list is the property's,
    // so the server is the one that decides: one live room per name, kind and day.
    const twin = await tx.query<{ id: string }>(
        `SELECT id FROM work_item
         WHERE session_id = $1 AND kind = $2 AND service_date = $3 AND deleted_at IS NULL
           AND lower(btrim(room)) = lower(btrim($4)) AND id <> $5
         LIMIT 1`,
        [who.session, op.kind, op.serviceDate, op.room.trim(), op.itemId],
    );
    if (twin.rows.length > 0) return reject(op, 'that room is already on the list');

    const inserted = await tx.query(
        `INSERT INTO work_item (id, kind, room, service_date, session_id) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [op.itemId, op.kind, op.room.trim(), op.serviceDate, who.session],
    );
    if (inserted.rows.length === 0) return reject(op, 'item already exists');

    const revs: Partial<Record<FieldKey, number>> = {};
    let seq = 0;
    for (const [field, value] of Object.entries(fields) as [FieldKey, unknown][]) {
        await tx.query(
            `INSERT INTO work_item_field (item_id, field, value, rev, actor) VALUES ($1, $2, $3::jsonb, 1, $4)`,
            [op.itemId, field, JSON.stringify(value), who.actor],
        );
        const change = await tx.query<{ seq: string }>(
            `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id)
             VALUES ($1, $2, $3::jsonb, 1, $4, $5, $6, $7) RETURNING seq`,
            [op.itemId, field, JSON.stringify(value), who.actor, who.deviceId, op.opId, who.session],
        );
        seq = Math.max(seq, Number(change.rows[0]?.seq ?? 0));
        revs[field] = 1;
    }
    return { opId: op.opId, status: 'applied', itemId: op.itemId, revs, seq };
}

async function applySet(tx: Db, op: SetOp, who: Who): Promise<OpResult> {
    const item = await tx.query<{ kind: ItemKind; deleted_at: Date | string | null }>(
        'SELECT kind, deleted_at FROM work_item WHERE id = $1 AND session_id = $2',
        [op.itemId, who.session],
    );
    const kind = item.rows[0]?.kind;
    if (!kind) return reject(op, 'unknown item');
    // A phone that was away can write to a room that has since been removed.
    if (item.rows[0]?.deleted_at) return reject(op, 'item was removed');

    const check = validateField(kind, op.field, op.value);
    if (!check.ok) return reject(op, check.reason);

    const current = await tx.query<{ value: unknown; rev: number; actor: string; updated_at: Date | string }>(
        `SELECT value, rev, actor, updated_at FROM work_item_field
         WHERE item_id = $1 AND field = $2 FOR UPDATE`,
        [op.itemId, op.field],
    );
    const row = current.rows[0];

    if (!row) {
        if (op.baseRev !== 0) {
            return recordConflict(tx, op, who, { theirs: null, theirsRev: 0, theirsActor: '', theirsAt: new Date().toISOString() });
        }
        const inserted = await tx.query<{ rev: number }>(
            `INSERT INTO work_item_field (item_id, field, value, rev, actor) VALUES ($1, $2, $3::jsonb, 1, $4) RETURNING rev`,
            [op.itemId, op.field, JSON.stringify(op.value), who.actor],
        );
        const change = await tx.query<{ seq: string }>(
            `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id)
             VALUES ($1, $2, $3::jsonb, 1, $4, $5, $6, $7) RETURNING seq`,
            [op.itemId, op.field, JSON.stringify(op.value), who.actor, who.deviceId, op.opId, who.session],
        );
        return {
            opId: op.opId,
            status: 'applied',
            itemId: op.itemId,
            revs: { [op.field]: inserted.rows[0]?.rev ?? 1 },
            seq: Number(change.rows[0]?.seq ?? 0),
        };
    }

    if (row.rev !== op.baseRev) {
        // The same phone writing twice before the first answer came back is its own
        // ordering, not a disagreement: the write goes on top rather than asking a
        // person to choose between two values only one of them wrote.
        if (!(op.baseRev <= row.rev && (await onlyThisDevice(tx, op.itemId, op.field, op.baseRev, who.deviceId)))) {
            return recordConflict(tx, op, who, {
                theirs: row.value,
                theirsRev: row.rev,
                theirsActor: row.actor,
                theirsAt: new Date(row.updated_at).toISOString(),
            });
        }
    }

    if (op.field === 'status' && !canTransition(kind, String(row.value), String(op.value))) {
        return reject(op, `status cannot move from ${String(row.value)} to ${String(op.value)}`);
    }

    const updated = await tx.query<{ rev: number }>(
        `UPDATE work_item_field SET value = $3::jsonb, rev = rev + 1, actor = $4, updated_at = now()
         WHERE item_id = $1 AND field = $2 RETURNING rev`,
        [op.itemId, op.field, JSON.stringify(op.value), who.actor],
    );
    const rev = updated.rows[0]?.rev ?? row.rev + 1;
    const change = await tx.query<{ seq: string }>(
        `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8) RETURNING seq`,
        [op.itemId, op.field, JSON.stringify(op.value), rev, who.actor, who.deviceId, op.opId, who.session],
    );
    await tx.query('UPDATE work_item SET updated_at = now() WHERE id = $1', [op.itemId]);
    return { opId: op.opId, status: 'applied', itemId: op.itemId, revs: { [op.field]: rev }, seq: Number(change.rows[0]?.seq ?? 0) };
}

/**
 * Every change to one field since the version the phone was looking at came from
 * that same phone. A phone cannot disagree with itself, so a write that only raced
 * its own earlier write is applied instead of becoming a decision for a person.
 */
async function onlyThisDevice(tx: Db, itemId: string, field: string, base: number, deviceId: string): Promise<boolean> {
    const others = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM change
         WHERE item_id = $1 AND field = $2 AND rev > $3 AND device_id <> $4`,
        [itemId, field, base, deviceId],
    );
    return Number(others.rows[0]?.n ?? 0) === 0;
}

interface MovedField {
    field: FieldKey;
    rev: number;
    actor: string;
    at: string;
}

/**
 * Removing a room. The phone sends the versions it was looking at, so a delete
 * that would throw away somebody else's work is held as a conflict on the item
 * itself instead of being taken.
 */
async function applyDelete(tx: Db, op: DeleteOp, who: Who): Promise<OpResult> {
    const found = await tx.query<{ deleted_at: Date | string | null; room: string; kind: ItemKind; service_date: Date | string }>(
        'SELECT deleted_at, room, kind, service_date FROM work_item WHERE id = $1 AND session_id = $2 FOR UPDATE',
        [op.itemId, who.session],
    );
    const item = found.rows[0];
    if (!item) return reject(op, 'unknown item');
    if (item.deleted_at) return { opId: op.opId, status: 'deleted', itemId: op.itemId, seq: 0 };

    const current = await tx.query<{ field: FieldKey; rev: number; actor: string; updated_at: Date | string }>(
        'SELECT field, rev, actor, updated_at FROM work_item_field WHERE item_id = $1',
        [op.itemId],
    );
    const moved: MovedField[] = [];
    for (const row of current.rows) {
        const base = op.base[row.field] ?? 0;
        if (row.rev === base) continue;
        // A phone racing its own writes on a slow connection is not two people
        // disagreeing: a room added, assigned and then removed in a few seconds can
        // reach the server with a base older than the phone's own later write. Only a
        // change from another device makes this a decision for a person.
        if (base <= row.rev && (await onlyThisDevice(tx, op.itemId, row.field, base, who.deviceId))) continue;
        moved.push({ field: row.field, rev: row.rev, actor: row.actor, at: new Date(row.updated_at).toISOString() });
    }
    if (moved.length > 0) return recordDeleteConflict(tx, op, who, moved);

    return tombstone(tx, op.itemId, who, op.opId, {
        room: item.room,
        kind: item.kind,
        serviceDate: item.service_date instanceof Date ? item.service_date.toISOString().slice(0, 10) : String(item.service_date).slice(0, 10),
    });
}

/**
 * The room is gone, but the row stays: the tombstone is a change like any other,
 * so every phone learns about it on its next pull, and the open decisions on that
 * room close with it.
 */
async function tombstone(
    tx: Db,
    itemId: string,
    who: Who,
    opId: string,
    room: { room: string; kind: ItemKind; serviceDate?: string },
): Promise<OpResult> {
    await tx.query('UPDATE work_item SET deleted_at = now(), updated_at = now() WHERE id = $1', [itemId]);
    const change = await tx.query<{ seq: string }>(
        `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id)
         VALUES ($1, 'record', $2::jsonb, 0, $3, $4, $5, $6) RETURNING seq`,
        [
            itemId,
            JSON.stringify({ deleted: true, room: room.room, kind: room.kind, serviceDate: room.serviceDate, at: new Date().toISOString() }),
            who.actor,
            who.deviceId,
            opId,
            who.session,
        ],
    );
    await tx.query(
        `UPDATE conflict SET resolved_at = now(), resolution = 'theirs' WHERE item_id = $1 AND resolved_at IS NULL`,
        [itemId],
    );
    return { opId, status: 'deleted', itemId, seq: Number(change.rows[0]?.seq ?? 0) };
}

/**
 * Putting a removed room back. The removal kept the row, so the room returns
 * with the fields and history it had: nothing is rebuilt and nothing is guessed.
 * A restore that arrives twice, or after somebody else has already put the room
 * back, changes nothing and says so.
 */
async function applyRestore(tx: Db, op: RestoreOp, who: Who): Promise<OpResult> {
    const found = await tx.query<{ deleted_at: Date | string | null; room: string; kind: ItemKind }>(
        'SELECT deleted_at, room, kind FROM work_item WHERE id = $1 AND session_id = $2 FOR UPDATE',
        [op.itemId, who.session],
    );
    const item = found.rows[0];
    if (!item) return reject(op, 'unknown item');
    if (!item.deleted_at) return { opId: op.opId, status: 'restored', itemId: op.itemId, seq: 0 };

    await tx.query('UPDATE work_item SET deleted_at = NULL, updated_at = now() WHERE id = $1', [op.itemId]);
    const change = await tx.query<{ seq: string }>(
        `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id, session_id)
         VALUES ($1, 'record', $2::jsonb, 0, $3, $4, $5, $6) RETURNING seq`,
        [
            op.itemId,
            JSON.stringify({ deleted: false, room: item.room, kind: item.kind, at: new Date().toISOString() }),
            who.actor,
            who.deviceId,
            op.opId,
            who.session,
        ],
    );
    return { opId: op.opId, status: 'restored', itemId: op.itemId, seq: Number(change.rows[0]?.seq ?? 0) };
}

/**
 * A delete held against changes made after the phone last looked. Both sides are
 * kept: the removal on one side, and what moved on the other, so the card can say
 * who changed what and when.
 */
async function recordDeleteConflict(tx: Db, op: DeleteOp, who: Who, moved: MovedField[]): Promise<OpResult> {
    const theirs = { changed: moved, base: op.base };
    const inserted = await tx.query<{ id: string }>(
        `INSERT INTO conflict (item_id, field, op_id, device_id, actor, mine, theirs, base_rev, current_rev, session_id)
         VALUES ($1, 'record', $2, $3, $4, $5::jsonb, $6::jsonb, 0, $7, $8)
         ON CONFLICT (item_id, field) WHERE resolved_at IS NULL
         DO UPDATE SET op_id = excluded.op_id, device_id = excluded.device_id, actor = excluded.actor,
                       mine = excluded.mine, theirs = excluded.theirs, base_rev = excluded.base_rev,
                       current_rev = excluded.current_rev, created_at = now()
         RETURNING id`,
        [op.itemId, op.opId, who.deviceId, who.actor, JSON.stringify({ delete: true }), JSON.stringify(theirs), moved.length, who.session],
    );
    const conflictId = inserted.rows[0]?.id;
    if (!conflictId) throw new Error('conflict insert returned no id');
    return {
        opId: op.opId,
        status: 'conflict',
        itemId: op.itemId,
        field: 'record',
        conflictId,
        yours: { delete: true },
        theirs,
        theirsRev: 0,
        theirsActor: moved[0]?.actor ?? '',
        theirsAt: moved[0]?.at ?? new Date().toISOString(),
    };
}

interface TheirSide {
    theirs: unknown;
    theirsRev: number;
    theirsActor: string;
    theirsAt: string;
}

/**
 * The field moved under the client. Nothing is overwritten: the change is kept
 * on the conflict row with both values, and one open conflict per field is
 * refreshed rather than stacked.
 */
async function recordConflict(tx: Db, op: SetOp, who: Who, their: TheirSide): Promise<OpResult> {
    const inserted = await tx.query<{ id: string }>(
        `INSERT INTO conflict (item_id, field, op_id, device_id, actor, mine, theirs, base_rev, current_rev, session_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10)
         ON CONFLICT (item_id, field) WHERE resolved_at IS NULL
         DO UPDATE SET op_id = excluded.op_id, device_id = excluded.device_id, actor = excluded.actor,
                       mine = excluded.mine, theirs = excluded.theirs, base_rev = excluded.base_rev,
                       current_rev = excluded.current_rev, created_at = now()
         RETURNING id`,
        [
            op.itemId,
            op.field,
            op.opId,
            who.deviceId,
            who.actor,
            JSON.stringify(op.value),
            JSON.stringify(their.theirs),
            op.baseRev,
            their.theirsRev,
            who.session,
        ],
    );
    const conflictId = inserted.rows[0]?.id;
    if (!conflictId) throw new Error('conflict insert returned no id');
    return {
        opId: op.opId,
        status: 'conflict',
        itemId: op.itemId,
        field: op.field,
        conflictId,
        yours: op.value,
        theirs: their.theirs,
        theirsRev: their.theirsRev,
        theirsActor: their.theirsActor,
        theirsAt: their.theirsAt,
    };
}
