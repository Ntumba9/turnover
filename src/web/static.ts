import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

/**
 * Serves the app from `root`. Only files under that directory are reachable:
 * a path that resolves outside it, or that names a directory, is not served.
 * Returns false so the caller can answer 404.
 */
export async function serveStatic(root: string, pathname: string, response: ServerResponse): Promise<boolean> {
    let decoded: string;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return false;
    }
    const base = resolve(root);
    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const target = resolve(base, relative);
    if (target !== base && !target.startsWith(`${base}${sep}`)) return false;

    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) return false;

    const body = await readFile(target);
    response.writeHead(200, {
        'content-type': TYPES[extname(target)] ?? 'application/octet-stream',
        'content-length': body.byteLength,
        'cache-control': 'no-store',
    });
    response.end(body);
    return true;
}
