import pg from 'pg';
import type { Db, QueryResult } from './types.js';

class PgDb implements Db {
    constructor(private readonly client: pg.Pool | pg.PoolClient, private readonly pooled: boolean) {}

    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
        const result = await this.client.query(sql, params as unknown[]);
        return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
    }

    async exec(sql: string): Promise<void> {
        await this.client.query(sql);
    }

    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
        if (!this.pooled) throw new Error('nested transactions are not supported');
        const client = await (this.client as pg.Pool).connect();
        try {
            await client.query('BEGIN');
            const tx = new PgDb(client, false);
            const value = await fn(tx);
            await client.query('COMMIT');
            return value;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async close(): Promise<void> {
        if (this.pooled) await (this.client as pg.Pool).end();
    }
}

export function connectPg(connectionString: string): Db {
    const max = Number(process.env.PG_POOL_MAX ?? 10);
    return new PgDb(new pg.Pool({ connectionString, max: Number.isFinite(max) && max > 0 ? max : 10 }), true);
}
