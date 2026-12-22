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
    body: unknown;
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

    if (method === 'GET' && path.startsWith('/items/')) {
        const item = await getItem(db, path.slice('/items/'.length));
        if (!item) throw new HttpError(404, 'no such item');
        return { status: 200, body: { item } };
    }

    if (method === 'GET' && path === '/conflicts') {
        const openOnly = query.get('open') !== 'false';
        return { status: 200, body: { conflicts: await listConflicts(db, openOnly) } };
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
