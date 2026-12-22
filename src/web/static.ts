import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

export interface StaticFile {
    body: Buffer;
    type: string;
}

/**
 * Reads a file from the app directory. Only files under `root` are reachable:
 * a path that resolves outside it, or that names a directory, is not served.
 * Returns null so the caller can answer 404.
 */
export async function readStatic(root: string, pathname: string): Promise<StaticFile | null> {
    let decoded: string;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return null;
    }
    const base = resolve(root);
    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const target = resolve(base, relative);
    if (target !== base && !target.startsWith(`${base}${sep}`)) return null;

    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) return null;

    return { body: await readFile(target), type: TYPES[extname(target)] ?? 'application/octet-stream' };
}
