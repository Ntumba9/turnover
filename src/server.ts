import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, port, seedingEnabled } from './config.js';
import { migrate } from './db/migrate.js';
import type { Db } from './db/types.js';
import { resetDemo, seedDemo } from './demo/seed.js';
import { handleRequest, HttpError, isMissingRoute } from './http/router.js';
import { sweepOrphanPhotos } from './sync/photos.js';
import { readStatic } from './web/static.js';

const MAX_BODY_BYTES = 1_000_000;
const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** The reset route exists only for a demo run started with TURNOVER_DEMO=1. */
function demoEnabled(): boolean {
    return process.env.TURNOVER_DEMO === '1';
}

/**
 * A public demo gives every visitor their own rooms, so one person trying the app
 * cannot change what another person is looking at. Off unless asked for.
 */
function publicDemoEnabled(): boolean {
    return process.env.TURNOVER_PUBLIC_DEMO === '1';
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

/**
 * The local server: the shared API, the files in public/, and the demo reset that
 * only a local demo run gets. The deployed function mounts the same API without
 * that route, which is why a public deployment cannot be wiped from a browser.
 */
async function route(db: Db, request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const method = request.method ?? 'GET';
    const path = url.pathname;

    if (method === 'POST' && path === '/demo/reset') {
        if (!demoEnabled()) throw new HttpError(404, 'no such route');
        sendJson(response, 200, { seeded: await resetDemo(db) });
        return;
    }

    const body = method === 'POST' || method === 'PUT' ? await readJson(request) : null;

    try {
        const answer = await handleRequest(
            db,
            { method, path, query: url.searchParams, body, session: sessionHeader(request.headers['x-demo-session']) },
            { demo: demoEnabled(), publicDemo: publicDemoEnabled() },
        );
        if (answer.raw) {
            response.writeHead(answer.status, {
                'content-type': answer.raw.type,
                'content-length': answer.raw.bytes.byteLength,
                'cache-control': answer.raw.cache,
            });
            response.end(answer.raw.bytes);
            return;
        }
        sendJson(response, answer.status, answer.body);
        return;
    } catch (error) {
        if (!isMissingRoute(error)) throw error;
    }

    if (method === 'GET') {
        const file = await readStatic(publicDir, path);
        if (file) {
            response.writeHead(200, {
                'content-type': file.type,
                'content-length': file.body.byteLength,
                'cache-control': 'no-store',
            });
            response.end(file.body);
            return;
        }
    }

    throw new HttpError(404, 'no such route');
}

/** The header a browser sends so its own set of demo rooms is used. */
function sessionHeader(value: string | string[] | undefined): string | undefined {
    if (Array.isArray(value)) return value[0];
    return value;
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
    // A picture nothing points at is a leak, and a laptop that has been running for
    // weeks is where it shows. Cheap enough to do on every start.
    await sweepOrphanPhotos(db);
    if (demoEnabled() && seedingEnabled()) {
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
