export interface QueryResult<T> {
    rows: T[];
    rowCount: number;
}

/**
 * The only database surface the sync engine uses. Two adapters implement it:
 * node-postgres against a real server, and PGlite (Postgres compiled to WASM)
 * for tests and local runs. Both speak the same SQL.
 */
export interface Db {
    query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
    /** Runs a script that may hold several statements. Migrations use it. */
    exec(sql: string): Promise<void>;
    transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
    close(): Promise<void>;
}

export function json(value: unknown): string {
    return JSON.stringify(value);
}
