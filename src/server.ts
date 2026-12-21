import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, port } from './config.js';
import { migrate } from './db/migrate.js';
import type { Db } from './db/types.js';
import { resetDemo, seedDemo } from './demo/seed.js';
import { applyBatch } from './sync/apply.js';
import { getItem, listConflicts, listItems, pullChanges, resolveConflict } from './sync/read.js';
import type { SyncRequest } from './sync/protocol.js';
import { serveStatic } from './web/static.js';

const MAX_BODY_BYTES = 1_000_000;
const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** The reset route exists only for a demo run started with TURNOVER_DEMO=1. */
function demoEnabled(): boolean {
    return process.env.TURNOVER_DEMO === '1';
}

class HttpError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'cache-control': 'no-store',
    });
    response.end(payload);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
        chunks.push(chunk as Buffer);
    }
    if (size === 0) return null;
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, 'body must be valid JSON');
    }
}

function parseSyncRequest(body: unknown): SyncRequest {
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

async function route(db: Db, request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const method = request.method ?? 'GET';
    const path = url.pathname;

    if (method === 'GET' && path === '/health') {
        sendJson(response, 200, { ok: true, demo: demoEnabled() });
        return;
    }

    if (method === 'POST' && path === '/demo/reset') {
        if (!demoEnabled()) throw new HttpError(404, 'no such route');
        sendJson(response, 200, { seeded: await resetDemo(db) });
        return;
    }

    if (method === 'POST' && path === '/sync') {
        const body = await readJson(request);
        sendJson(response, 200, await applyBatch(db, parseSyncRequest(body)));
        return;
    }

    if (method === 'GET' && path === '/changes') {
        const cursor = Number(url.searchParams.get('cursor') ?? 0);
        if (!Number.isInteger(cursor) || cursor < 0) throw new HttpError(400, 'cursor must be a non-negative integer');
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 200), 500);
        sendJson(response, 200, await pullChanges(db, cursor, limit));
        return;
    }

    if (method === 'GET' && path === '/items') {
        sendJson(response, 200, { items: await listItems(db) });
        return;
    }

    if (method === 'GET' && path.startsWith('/items/')) {
        const item = await getItem(db, path.slice('/items/'.length));
        if (!item) throw new HttpError(404, 'no such item');
        sendJson(response, 200, { item });
        return;
    }

    if (method === 'GET' && path === '/conflicts') {
        const openOnly = url.searchParams.get('open') !== 'false';
        sendJson(response, 200, { conflicts: await listConflicts(db, openOnly) });
        return;
    }

    const resolve = /^\/conflicts\/([0-9a-f-]{36})\/resolve$/.exec(path);
    if (method === 'POST' && resolve) {
        const body = (await readJson(request)) as Record<string, unknown> | null;
        const resolution = body?.resolution;
        const actor = body?.actor;
        const deviceId = body?.deviceId;
        if (resolution !== 'mine' && resolution !== 'theirs') throw new HttpError(400, 'resolution must be mine or theirs');
        if (typeof actor !== 'string' || actor.length === 0) throw new HttpError(400, 'actor is required');
        if (typeof deviceId !== 'string' || deviceId.length === 0) throw new HttpError(400, 'deviceId is required');
        const outcome = await resolveConflict(db, { conflictId: resolve[1]!, resolution, actor, deviceId });
        if (outcome.status === 'not_found') throw new HttpError(404, 'no such conflict');
        if (outcome.status === 'moved') throw new HttpError(409, 'the field changed again; reload before resolving');
        if (outcome.status === 'illegal') throw new HttpError(409, outcome.reason);
        sendJson(response, 200, { conflict: outcome.conflict });
        return;
    }

    if (method === 'GET' && (await serveStatic(publicDir, path, response))) return;

    throw new HttpError(404, 'no such route');
}

export async function startServer(db: Db, listenPort: number): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer((request, response) => {
        const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
        const started = Date.now();
        route(db, request, response, url)
            .catch((error: unknown) => {
                const status = error instanceof HttpError ? error.status : 500;
                const message = error instanceof Error ? error.message : 'unexpected error';
                if (status === 500) console.error(`${request.method} ${url.pathname} failed:`, error);
                if (!response.headersSent) sendJson(response, status, { error: message });
            })
            .finally(() => {
                console.log(`${request.method} ${url.pathname} ${response.statusCode} ${Date.now() - started}ms`);
            });
    });

    await new Promise<void>((resolve) => server.listen(listenPort, resolve));
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : listenPort;

    return {
        url: `http://localhost:${actualPort}`,
        close: () =>
            new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
            }),
    };
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const db = await openDatabase();
    await migrate(db);
    if (demoEnabled()) {
        const seeded = await seedDemo(db);
        if (seeded) console.log(`seeded ${seeded} demo items`);
    }
    const server = await startServer(db, port());
    console.log(`turnover listening on ${server.url}`);
    const shutdown = async () => {
        await server.close();
        await db.close();
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}
