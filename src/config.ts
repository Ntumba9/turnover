import { connectPg } from './db/pg.js';
import { connectPglite } from './db/pglite.js';
import type { Db } from './db/types.js';

/**
 * A real Postgres server when DATABASE_URL is set. Otherwise PGlite, the same
 * Postgres engine compiled to WASM, kept in DATA_DIR so a restart keeps data.
 */
export async function openDatabase(): Promise<Db> {
    const url = process.env.DATABASE_URL;
    if (url) return connectPg(url);
    return connectPglite(process.env.DATA_DIR ?? 'data/pglite');
}

export function port(): number {
    return Number(process.env.PORT ?? 4000);
}

/**
 * Whether a fresh database gets the fictional rooms. The demo needs them, a lodge
 * does not: with TURNOVER_SEED=0 the phones and the board start empty and every
 * room on them is one somebody added.
 */
export function seedingEnabled(): boolean {
    return process.env.TURNOVER_SEED !== '0';
}
