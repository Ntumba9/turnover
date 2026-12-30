import type { Db } from '../db/types.js';
import { readStatic } from '../web/static.js';
import { handleRequest, HttpError, isMissingRoute } from './router.js';

const MAX_BODY_BYTES = 1_000_000;

export interface HandlerOptions {
    db: Db;
    /** Reported by /health only. The demo reset route is never mounted here. */
    demo?: boolean;
    /** Every visitor gets their own set of rooms. On for the public deployment. */
    publicDemo?: boolean;
    /** Directory the app is served from, or null when something else serves it. */
    staticRoot?: string | null;
}

function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
}

/**
 * The deployed entry point. It speaks the Web request and response types a
 * serverless function hands over, and passes everything else to the same router
 * the local server uses.
 */
export function createFetchHandler(options: HandlerOptions): (request: Request) => Promise<Response> {
    return async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        let body: unknown = null;

        if (request.method !== 'GET' && request.method !== 'HEAD') {
            const text = await request.text();
            if (text.length > MAX_BODY_BYTES) return json(413, { error: 'body too large' });
            if (text.length > 0) {
                try {
                    body = JSON.parse(text);
                } catch {
                    return json(400, { error: 'body must be valid JSON' });
                }
            }
        }

        try {
            const answer = await handleRequest(
                options.db,
                {
                    method: request.method,
                    path: url.pathname,
                    query: url.searchParams,
                    body,
                    session: request.headers.get('x-demo-session') ?? undefined,
                },
                { demo: options.demo === true, publicDemo: options.publicDemo === true },
            );
            if (answer.raw) {
                return new Response(new Uint8Array(answer.raw.bytes), {
                    status: answer.status,
                    headers: { 'content-type': answer.raw.type, 'cache-control': answer.raw.cache },
                });
            }
            return json(answer.status, answer.body);
        } catch (error) {
            if (!isMissingRoute(error)) {
                const status = error instanceof HttpError ? error.status : 500;
                const message = error instanceof Error ? error.message : 'unexpected error';
                return json(status, { error: message });
            }
        }

        if (request.method === 'GET' && options.staticRoot) {
            const file = await readStatic(options.staticRoot, url.pathname);
            if (file) {
                return new Response(new Uint8Array(file.body), {
                    status: 200,
                    headers: { 'content-type': file.type, 'cache-control': 'no-store' },
                });
            }
        }

        return json(404, { error: 'no such route' });
    };
}
