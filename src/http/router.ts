import { seedingEnabled } from '../config.js';
import { isUuid } from '../domain/fields.js';
import { MAX_PHOTO_BYTES_PER_SESSION, MAX_PHOTOS_PER_SESSION } from '../domain/limits.js';
import type { Db } from '../db/types.js';
import { resetSession, seedSession } from '../demo/seed.js';
import { isIsoDay } from '../domain/days.js';
import { applyBatch } from '../sync/apply.js';
import { getItem, listConflicts, listItems, listRemoved, pullChanges, resolveConflict } from '../sync/read.js';
import type { SyncRequest } from '../sync/protocol.js';

/** A request the API can answer with a status and a JSON body, whatever the transport. */
export interface RouteRequest {
    method: string;
    path: string;
    query: URLSearchParams;
    body: unknown;
    /** Which set of rooms this request is about. The shared board's set unless a demo visitor has their own. */
    session?: string;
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
const SESSION_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A session is a name a browser keeps for itself, not a secret and not a login:
 * it separates one visitor's copy of the demo rooms from another's. Anything
 * that is not a plain name is refused rather than quietly ignored, so a client
 * that sends a broken one hears about it instead of sharing the board's rooms.
 */
export function sessionOf(request: RouteRequest): string {
    const raw = request.session;
    if (raw === undefined || raw === '') return 'shared';
    if (!SESSION_PATTERN.test(raw)) throw new HttpError(400, 'session must be 1 to 64 letters, digits, dashes or underscores');
    return raw;
}

export async function handleRequest(
    db: Db,
    request: RouteRequest,
    options: { demo?: boolean; publicDemo?: boolean } = {},
): Promise<RouteResponse> {
    // A public demo hands each visitor their own rooms. Anywhere else the session
    // header is ignored, so a real lodge cannot be split into sets by a header.
    const session = options.publicDemo === true ? sessionOf(request) : 'shared';
    if (session !== 'shared' && seedingEnabled()) await seedSession(db, session);
    const { method, path, query, body } = request;

    if (method === 'GET' && path === '/health') {
        return {
            status: 200,
            body: {
                ok: true,
                demo: options.demo === true,
                publicDemo: options.publicDemo === true,
                // Who works here, so a lodge can put its own names on the phones.
                // Empty means the app keeps the three it ships with.
                staff: staffNames(),
            },
        };
    }

    if (method === 'POST' && path === '/session/reset') {
        if (options.publicDemo !== true) throw new HttpError(404, 'no such route');
        return { status: 200, body: { seeded: await resetSession(db, session) } };
    }

    if (method === 'POST' && path === '/sync') {
        return { status: 200, body: await applyBatch(db, parseSyncRequest(body), session) };
    }

    if (method === 'GET' && path === '/changes') {
        const cursor = Number(query.get('cursor') ?? 0);
        if (!Number.isInteger(cursor) || cursor < 0) throw new HttpError(400, 'cursor must be a non-negative integer');
        const limit = Math.min(Number(query.get('limit') ?? 200), 500);
        return { status: 200, body: await pullChanges(db, cursor, limit, session) };
    }

    if (method === 'GET' && path === '/shift') {
        return { status: 200, body: await shiftHistory(db, query) };
    }

    if (method === 'GET' && path === '/items') {
        const from = query.get('from');
        const to = query.get('to');
        if (from !== null && !isIsoDay(from)) throw new HttpError(400, 'from must be a day, like 2026-12-30');
        if (to !== null && !isIsoDay(to)) throw new HttpError(400, 'to must be a day, like 2026-12-31');
        if (from !== null && to !== null && from > to) throw new HttpError(400, 'from must not be after to');
        return {
            status: 200,
            body: { items: await listItems(db, session, { ...(from === null ? {} : { from }), ...(to === null ? {} : { to }) }) },
        };
    }

    if (method === 'GET' && path === '/removed') {
        const from = query.get('from');
        const to = query.get('to');
        if (from !== null && !isIsoDay(from)) throw new HttpError(400, 'from must be a day, like 2026-12-30');
        if (to !== null && !isIsoDay(to)) throw new HttpError(400, 'to must be a day, like 2026-12-31');
        if (from !== null && to !== null && from > to) throw new HttpError(400, 'from must not be after to');
        return {
            status: 200,
            body: {
                removed: await listRemoved(db, session, { ...(from === null ? {} : { from }), ...(to === null ? {} : { to }) }),
            },
        };
    }

    const history = /^\/items\/([0-9a-f-]{36})\/history$/.exec(path);
    if (method === 'GET' && history) {
        // A removed room keeps its record: the row is still there, marked, and the
        // question "what happened to Room 6" is asked after it is gone.
        // The id alone is not enough: a public demo gives every visitor their own set
        // of rooms, and a history read by id would answer with another visitor's room.
        const item = await db.query<{ id: string; room: string; kind: string; service_date: Date | string }>(
            'SELECT id, room, kind, service_date FROM work_item WHERE id = $1 AND session_id = $2',
            [history[1], session],
        );
        if (item.rows.length === 0) throw new HttpError(404, 'no such item');
        const anchor = item.rows[0]!;
        const before = query.get('before');
        const beforeSeq = before === null ? null : Number(before);
        if (beforeSeq !== null && (!Number.isInteger(beforeSeq) || beforeSeq <= 0)) {
            throw new HttpError(400, 'before must be a positive change number');
        }
        const limit = Math.min(Math.max(Number(query.get('limit') ?? 50), 1), 200);
        const fields = parseFields(query.get('fields'));
        const decisions = query.get('only') === 'decisions';
        const rows = await db.query<{
            seq: string;
            field: string;
            value: unknown;
            actor: string;
            device_id: string;
            at: Date | string;
            reason: string;
        }>(
            // A room that is removed and put back the same day comes back as a new
            // row with a new id, because that is what the phone sends. The manager
            // still means the same room, so the record is read across both: same
            // room, same kind, same day. A maintenance ticket on Room 9 stays its
            // own record.
            `SELECT c.seq, c.field, c.value, c.actor, c.device_id, c.at, c.reason FROM change c
             JOIN work_item i ON i.id = c.item_id
             WHERE (c.item_id = $1 OR (i.room = $5 AND i.kind = $6 AND i.service_date = $7))
               AND i.session_id = $9
               AND ($2::bigint IS NULL OR c.seq < $2)
               AND ($4::text[] IS NULL OR c.field = ANY($4::text[]))
               AND (NOT $8::boolean OR c.field = 'record' OR c.reason <> 'edit')
             ORDER BY c.seq DESC LIMIT $3`,
            [
                history[1],
                beforeSeq,
                limit + 1,
                fields,
                anchor.room,
                anchor.kind,
                anchor.service_date instanceof Date
                    ? anchor.service_date.toISOString().slice(0, 10)
                    : String(anchor.service_date).slice(0, 10),
                decisions,
                session,
            ],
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
                    reason: row.reason,
                })),
                hasMore,
            },
        };
    }

    if (method === 'GET' && path.startsWith('/items/')) {
        const item = await getItem(db, path.slice('/items/'.length), session);
        if (!item) throw new HttpError(404, 'no such item');
        return { status: 200, body: { item } };
    }

    if (method === 'GET' && path === '/conflicts') {
        const openOnly = query.get('open') !== 'false';
        return { status: 200, body: { conflicts: await listConflicts(db, openOnly, session) } };
    }

    if (method === 'POST' && path === '/photos') {
        return { status: 200, body: await savePhoto(db, body, session) };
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
        const outcome = await resolveConflict(db, { conflictId: resolve[1]!, resolution, actor, deviceId, session });
        if (outcome.status === 'not_found') throw new HttpError(404, 'no such conflict');
        if (outcome.status === 'moved') throw new HttpError(409, 'the field changed again; reload before resolving');
        if (outcome.status === 'illegal') throw new HttpError(409, outcome.reason);
        return { status: 200, body: { conflict: outcome.conflict } };
    }

    throw new HttpError(404, 'no such route');
}

/**
 * The names the phones offer for who is holding them. A real lodge sets
 * TURNOVER_STAFF; unset, the app keeps its own three, which is what the demo wants.
 */
export function staffNames(): string[] {
    const raw = process.env.TURNOVER_STAFF ?? '';
    return raw
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name !== '' && name.length <= 40)
        .slice(0, 12);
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
async function savePhoto(db: Db, body: unknown, session: string): Promise<{ photoId: string; url: string; duplicate: boolean }> {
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

    const item = await db.query<{ id: string }>(
        'SELECT id FROM work_item WHERE id = $1 AND deleted_at IS NULL AND session_id = $2',
        [input.itemId, session],
    );
    if (item.rows.length === 0) throw new HttpError(404, 'no such item');

    // The same ceiling as the rooms: a public demo with no login, so one set of
    // rooms cannot be filled with pictures from a script.
    const kept = await db.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM photo p JOIN work_item i ON i.id = p.item_id WHERE i.session_id = $1`,
        [session],
    );
    if (Number(kept.rows[0]?.count ?? 0) >= MAX_PHOTOS_PER_SESSION) {
        throw new HttpError(429, `this set of rooms has reached its limit of ${MAX_PHOTOS_PER_SESSION} pictures`);
    }
    const weight = await db.query<{ bytes: string }>(
        `SELECT coalesce(sum(p.byte_size), 0)::text AS bytes FROM photo p JOIN work_item i ON i.id = p.item_id WHERE i.session_id = $1`,
        [session],
    );
    if (Number(weight.rows[0]?.bytes ?? 0) + bytes.byteLength > MAX_PHOTO_BYTES_PER_SESSION) {
        throw new HttpError(
            429,
            `this set of rooms has reached its limit of ${Math.round(MAX_PHOTO_BYTES_PER_SESSION / (1024 * 1024))} MB of pictures`,
        );
    }

    const inserted = await db.query(
        `INSERT INTO photo (id, item_id, mime, width, height, byte_size, bytes, actor, device_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO NOTHING`,
        [photoId, input.itemId, input.mime, width, height, bytes.byteLength, bytes, input.actor, input.deviceId],
    );
    return { photoId, url: `/photos/${photoId}`, duplicate: inserted.rowCount === 0 };
}

/** The fields a caller may ask for. Anything else is a mistake worth saying out loud. */
const KNOWN_FIELDS = ['status', 'assignee', 'priority', 'note', 'photo', 'record'];

function parseFields(raw: string | null): string[] | null {
    if (raw === null || raw.trim() === '') return null;
    const fields = raw
        .split(',')
        .map((field) => field.trim())
        .filter((field) => field.length > 0);
    if (fields.length === 0) return null;
    for (const field of fields) {
        if (!KNOWN_FIELDS.includes(field)) throw new HttpError(400, `unknown field ${field}`);
    }
    return fields;
}

/**
 * The whole property for a window of time: every change, with the room it belongs
 * to. This is the manager's question ("what happened this shift"), which no single
 * room's history answers.
 */
async function shiftHistory(db: Db, query: URLSearchParams): Promise<{
    from: string;
    to: string;
    changes: {
        seq: number;
        itemId: string;
        room: string;
        kind: string;
        field: string;
        value: unknown;
        actor: string;
        at: string;
    }[];
    counts: Record<string, number>;
    lastChangeAt: string | null;
}> {
    const to = parseInstant(query.get('to'), new Date());
    const from = parseInstant(query.get('from'), new Date(to.getTime() - 12 * 60 * 60 * 1000));
    if (from.getTime() >= to.getTime()) throw new HttpError(400, 'from must be before to');
    const fields = parseFields(query.get('fields'));
    // "Decisions and removals" is a real filter now that a change says why it
    // happened: a settled decision is a change somebody at the desk made, and a
    // removal is a removal. A status move is neither.
    const decisions = query.get('only') === 'decisions';

    const rows = await db.query<{
        seq: string;
        item_id: string;
        room: string;
        kind: string;
        field: string;
        value: unknown;
        actor: string;
        at: Date | string;
        reason: string;
    }>(
        `SELECT c.seq, c.item_id, i.room, i.kind, c.field, c.value, c.actor, c.at, c.reason
         FROM change c JOIN work_item i ON i.id = c.item_id
         WHERE c.at >= $1 AND c.at < $2
           AND ($3::text[] IS NULL OR c.field = ANY($3::text[]))
           AND (NOT $4::boolean OR c.field = 'record' OR c.reason <> 'edit')
         ORDER BY c.seq DESC LIMIT 500`,
        [from.toISOString(), to.toISOString(), fields, decisions],
    );

    const counts: Record<string, number> = {};
    for (const row of rows.rows) counts[row.field] = (counts[row.field] ?? 0) + 1;

    // An empty window is a fair answer, but a board that only says "nothing"
    // leaves the manager guessing whether the property is quiet or the page is
    // broken. The newest change before the window settles it.
    const last = await db.query<{ at: Date | string | null }>(
        `SELECT max(c.at) AS at FROM change c
         WHERE c.at < $1 AND ($2::text[] IS NULL OR c.field = ANY($2::text[]))`,
        [to.toISOString(), fields],
    );
    const newest = last.rows[0]?.at ?? null;

    return {
        from: from.toISOString(),
        to: to.toISOString(),
        changes: rows.rows.map((row) => ({
            seq: Number(row.seq),
            itemId: row.item_id,
            room: row.room,
            kind: row.kind,
            field: row.field,
            value: row.value,
            actor: row.actor,
            at: new Date(row.at).toISOString(),
            reason: row.reason,
        })),
        counts,
        lastChangeAt: newest === null ? null : new Date(newest).toISOString(),
    };
}

function parseInstant(raw: string | null, fallback: Date): Date {
    if (raw === null || raw === '') return fallback;
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) throw new HttpError(400, 'that is not a time');
    return parsed;
}
