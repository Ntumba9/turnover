import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { Db, QueryResult } from './types.js';

type Executor = {
    query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>;
    exec?(sql: string): Promise<unknown>;
};

class PgliteDb implements Db {
    constructor(private readonly client: Executor) {}

    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
        const result = await this.client.query<T>(sql, params);
        return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    }

    async exec(sql: string): Promise<void> {
        if (typeof this.client.exec === 'function') {
            await this.client.exec(sql);
            return;
        }
        await this.client.query(sql);
    }

    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
        const client = this.client as unknown as PGlite;
        if (typeof client.transaction !== 'function') throw new Error('nested transactions are not supported');
        return client.transaction(async (tx) => fn(new PgliteDb(tx as unknown as Executor)));
    }

    async close(): Promise<void> {
        const client = this.client as unknown as PGlite;
        if (typeof client.close === 'function') await client.close();
    }
}

/** Opens a PGlite database. Pass a directory to persist, or nothing for memory. */
export async function connectPglite(dataDir?: string): Promise<Db> {
    if (dataDir) {
        // PGlite creates the database directory itself, but not its parent.
        await mkdir(dirname(resolve(dataDir)), { recursive: true });
    }
    const db = dataDir ? await PGlite.create(dataDir) : new PGlite();
    return new PgliteDb(db as unknown as Executor);
}
