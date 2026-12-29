import { isUuid } from '../domain/fields.js';
import type { Db } from '../db/types.js';
import { applyBatch } from '../sync/apply.js';
import { getItem, listConflicts, listItems, pullChanges, resolveConflict } from '../sync/read.js';
import type { SyncRequest } from '../sync/protocol.js';

/** A request the API can answer with a status and a JSON body, whatever the transport. */
export interface RouteRequest {
    method: string;
    path: string;
    query: URLSearchParams;
    body: unknown;
}

export interface RouteResponse {
    status: number;
    body?: unknown;
    /** A picture, or anything else that is not JSON. */
    raw?: { type: string; bytes: Uint8Array; cache: string };
}

export class HttpError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

export function parseSyncRequest(body: unknown): SyncRequest {
    if (!body || typeof body !== 'object') throw new HttpError(400, 'body must be an object');
    const input = body as Record<string, unknown>;
    const deviceId = input.deviceId;
    const actor = input.actor;
    const ops = input.ops;
    if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 64) {
        throw new HttpError(400, 'deviceId is required');
    }
    if (typeof actor !== 'string' || actor.length === 0 || actor.length > 80) {
        throw new HttpError(400, 'actor is required');
    }
    if (!Array.isArray(ops)) throw new HttpError(400, 'ops must be an array');
    if (ops.length > 200) throw new HttpError(400, 'at most 200 operations per request');
    const cursor = input.cursor;
    if (cursor !== undefined && (typeof cursor !== 'number' || !Number.isInteger(cursor) || cursor < 0)) {
        throw new HttpError(400, 'cursor must be a non-negative integer');
    }
    return { deviceId, actor, ops: ops as SyncRequest['ops'], cursor: cursor as number | undefined };
}

/**
 * The API, with no transport in it and no demo routes: the reset button belongs
 * to a local demo run, so it lives in the local server and nowhere else. This is
 * the same function behind the Node server on a laptop and behind the deployed
 * function, which is why a deployed build cannot wipe its own data.
 */
export async function handleRequest(db: Db, request: RouteRequest, options: { demo?: boolean } = {}): Promise<RouteResponse> {
    const { method, path, query, body } = request;

    if (method === 'GET' && path === '/health') {
        return { status: 200, body: { ok: true, demo: options.demo === true } };
    }

    if (method === 'POST' && path === '/sync') {
        return { status: 200, body: await applyBatch(db, parseSyncRequest(body)) };
    }

    if (method === 'GET' && path === '/changes') {
        const cursor = Number(query.get('cursor') ?? 0);
        if (!Number.isInteger(cursor) || cursor < 0) throw new HttpError(400, 'cursor must be a non-negative integer');
        const limit = Math.min(Number(query.get('limit') ?? 200), 500);
        return { status: 200, body: await pullChanges(db, cursor, limit) };
    }

    if (method === 'GET' && path === '/items') {
        return { status: 200, body: { items: await listItems(db) } };
    }

    const history = /^\/items\/([0-9a-f-]{36})\/history$/.exec(path);
    if (method === 'GET' && history) {
        // A removed room keeps its record: the row is still there, marked, and the
        // question "what happened to Room 6" is asked after it is gone.
        const item = await db.query<{ id: string }>('SELECT id FROM work_item WHERE id = $1', [history[1]]);
        if (item.rows.length === 0) throw new HttpError(404, 'no such item');
        const before = query.get('before');
        const beforeSeq = before === null ? null : Number(before);
        if (beforeSeq !== null && (!Number.isInteger(beforeSeq) || beforeSeq <= 0)) {
            throw new HttpError(400, 'before must be a positive change number');
        }
        const limit = Math.min(Math.max(Number(query.get('limit') ?? 50), 1), 200);
        const rows = await db.query<{
            seq: string;
            field: string;
            value: unknown;
            actor: string;
            device_id: string;
            at: Date | string;
        }>(
            `SELECT seq, field, value, actor, device_id, at FROM change
             WHERE item_id = $1 AND ($2::bigint IS NULL OR seq < $2)
             ORDER BY seq DESC LIMIT $3`,
            [history[1], beforeSeq, limit + 1],
        );
        const hasMore = rows.rows.length > limit;
        const page = hasMore ? rows.rows.slice(0, limit) : rows.rows;
        return {
            status: 200,
            body: {
                history: page.map((row) => ({
                    seq: Number(row.seq),
                    field: row.field,
                    value: row.value,
                    actor: row.actor,
                    deviceId: row.device_id,
                    at: new Date(row.at).toISOString(),
                })),
                hasMore,
            },
        };
    }

    if (method === 'GET' && path.startsWith('/items/')) {
        const item = await getItem(db, path.slice('/items/'.length));
        if (!item) throw new HttpError(404, 'no such item');
        return { status: 200, body: { item } };
    }

    if (method === 'GET' && path === '/conflicts') {
        const openOnly = query.get('open') !== 'false';
        return { status: 200, body: { conflicts: await listConflicts(db, openOnly) } };
    }

    if (method === 'POST' && path === '/photos') {
        return { status: 200, body: await savePhoto(db, body) };
    }

    const photo = /^\/photos\/([0-9a-f-]{36})$/.exec(path);
    if (method === 'GET' && photo) {
        const found = await db.query<{ mime: string; bytes: Uint8Array | string }>(
            'SELECT mime, bytes FROM photo WHERE id = $1',
            [photo[1]],
        );
        const row = found.rows[0];
        if (!row) throw new HttpError(404, 'no such photo');
        return {
            status: 200,
            raw: {
                type: row.mime,
                bytes: typeof row.bytes === 'string' ? new Uint8Array(Buffer.from(row.bytes, 'base64')) : row.bytes,
                cache: 'public, max-age=31536000, immutable',
            },
        };
    }

    const resolve = /^\/conflicts\/([0-9a-f-]{36})\/resolve$/.exec(path);
    if (method === 'POST' && resolve) {
        const input = (body ?? {}) as Record<string, unknown>;
        const resolution = input.resolution;
        const actor = input.actor;
        const deviceId = input.deviceId;
        if (resolution !== 'mine' && resolution !== 'theirs') throw new HttpError(400, 'resolution must be mine or theirs');
        if (typeof actor !== 'string' || actor.length === 0) throw new HttpError(400, 'actor is required');
        if (typeof deviceId !== 'string' || deviceId.length === 0) throw new HttpError(400, 'deviceId is required');
        const outcome = await resolveConflict(db, { conflictId: resolve[1]!, resolution, actor, deviceId });
        if (outcome.status === 'not_found') throw new HttpError(404, 'no such conflict');
        if (outcome.status === 'moved') throw new HttpError(409, 'the field changed again; reload before resolving');
        if (outcome.status === 'illegal') throw new HttpError(409, outcome.reason);
        return { status: 200, body: { conflict: outcome.conflict } };
    }

    throw new HttpError(404, 'no such route');
}

export function isMissingRoute(error: unknown): boolean {
    return error instanceof HttpError && error.status === 404 && error.message === 'no such route';
}

/** The largest picture the server will keep, after the phone has already shrunk it. */
export const MAX_PHOTO_BYTES = 640 * 1024;

interface PhotoInput {
    photoId?: unknown;
    itemId?: unknown;
    actor?: unknown;
    deviceId?: unknown;
    mime?: unknown;
    width?: unknown;
    height?: unknown;
    data?: unknown;
}

/**
 * A photo arrives on its own, before the ticket that points at it. The id is the
 * phone's, so a retry after a dropped connection finds the row it already wrote
 * and returns the same answer instead of storing a second copy.
 */
async function savePhoto(db: Db, body: unknown): Promise<{ photoId: string; url: string; duplicate: boolean }> {
    const input = (body ?? {}) as PhotoInput;
    if (!isUuid(input.photoId)) throw new HttpError(400, 'photoId must be a uuid');
    if (!isUuid(input.itemId)) throw new HttpError(400, 'itemId must be a uuid');
    if (typeof input.actor !== 'string' || input.actor.length === 0 || input.actor.length > 80) {
        throw new HttpError(400, 'actor is required');
    }
    if (typeof input.deviceId !== 'string' || input.deviceId.length === 0 || input.deviceId.length > 64) {
        throw new HttpError(400, 'deviceId is required');
    }
    if (input.mime !== 'image/jpeg' && input.mime !== 'image/png') {
        throw new HttpError(400, 'mime must be image/jpeg or image/png');
    }
    const width = Number(input.width);
    const height = Number(input.height);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new HttpError(400, 'width and height must be positive integers');
    }
    if (typeof input.data !== 'string' || input.data.length === 0) throw new HttpError(400, 'data must be base64');

    const existing = await db.query<{ id: string }>('SELECT id FROM photo WHERE id = $1', [input.photoId]);
    const photoId = input.photoId;
    if (existing.rows.length > 0) return { photoId, url: `/photos/${photoId}`, duplicate: true };

    const bytes = Buffer.from(input.data, 'base64');
    if (bytes.byteLength === 0) throw new HttpError(400, 'data is not base64');
    if (bytes.byteLength > MAX_PHOTO_BYTES) {
        throw new HttpError(413, `a photo must be ${Math.round(MAX_PHOTO_BYTES / 1024)} KB or smaller`);
    }

    const item = await db.query<{ id: string }>('SELECT id FROM work_item WHERE id = $1 AND deleted_at IS NULL', [input.itemId]);
    if (item.rows.length === 0) throw new HttpError(404, 'no such item');

    const inserted = await db.query(
        `INSERT INTO photo (id, item_id, mime, width, height, byte_size, bytes, actor, device_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO NOTHING`,
        [photoId, input.itemId, input.mime, width, height, bytes.byteLength, bytes, input.actor, input.deviceId],
    );
    return { photoId, url: `/photos/${photoId}`, duplicate: inserted.rowCount === 0 };
}
