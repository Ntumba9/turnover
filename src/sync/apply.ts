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
import { pullChanges } from './read.js';
import type { CreateOp, Op, OpResult, SetOp, SyncRequest, SyncResponse } from './protocol.js';

interface Who {
    deviceId: string;
    actor: string;
}

/**
 * Applies a batch of operations. Each operation gets its own transaction, so a
 * rejected or conflicting operation never rolls back the rest of the batch.
 */
export async function applyBatch(db: Db, request: SyncRequest): Promise<SyncResponse> {
    const who: Who = { deviceId: request.deviceId, actor: request.actor };
    const results: OpResult[] = [];
    for (const op of request.ops) {
        results.push(await db.transaction((tx) => applyOne(tx, op, who)));
    }
    const pulled = await pullChanges(db, request.cursor ?? 0, 200);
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

    const result = op.type === 'create' ? await applyCreate(tx, op, who) : await applySet(tx, op, who);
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

    const inserted = await tx.query(
        `INSERT INTO work_item (id, kind, room, service_date) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [op.itemId, op.kind, op.room.trim(), op.serviceDate],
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
            `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id)
             VALUES ($1, $2, $3::jsonb, 1, $4, $5, $6) RETURNING seq`,
            [op.itemId, field, JSON.stringify(value), who.actor, who.deviceId, op.opId],
        );
        seq = Math.max(seq, Number(change.rows[0]?.seq ?? 0));
        revs[field] = 1;
    }
    return { opId: op.opId, status: 'applied', itemId: op.itemId, revs, seq };
}

async function applySet(tx: Db, op: SetOp, who: Who): Promise<OpResult> {
    const item = await tx.query<{ kind: ItemKind }>('SELECT kind FROM work_item WHERE id = $1', [op.itemId]);
    const kind = item.rows[0]?.kind;
    if (!kind) return reject(op, 'unknown item');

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
            `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id)
             VALUES ($1, $2, $3::jsonb, 1, $4, $5, $6) RETURNING seq`,
            [op.itemId, op.field, JSON.stringify(op.value), who.actor, who.deviceId, op.opId],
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
        return recordConflict(tx, op, who, {
            theirs: row.value,
            theirsRev: row.rev,
            theirsActor: row.actor,
            theirsAt: new Date(row.updated_at).toISOString(),
        });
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
        `INSERT INTO change (item_id, field, value, rev, actor, device_id, op_id)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7) RETURNING seq`,
        [op.itemId, op.field, JSON.stringify(op.value), rev, who.actor, who.deviceId, op.opId],
    );
    await tx.query('UPDATE work_item SET updated_at = now() WHERE id = $1', [op.itemId]);
    return { opId: op.opId, status: 'applied', itemId: op.itemId, revs: { [op.field]: rev }, seq: Number(change.rows[0]?.seq ?? 0) };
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
        `INSERT INTO conflict (item_id, field, op_id, device_id, actor, mine, theirs, base_rev, current_rev)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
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
