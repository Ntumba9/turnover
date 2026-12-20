import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './types.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/**
 * Applies every migration that has not run yet, in filename order, each in its
 * own transaction. Safe to run repeatedly.
 */
export async function migrate(db: Db): Promise<string[]> {
    await db.query(`CREATE TABLE IF NOT EXISTS schema_migration (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
    )`);

    const applied = new Set(
        (await db.query<{ name: string }>('SELECT name FROM schema_migration')).rows.map((row) => row.name),
    );

    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort();
    const ran: string[] = [];

    for (const file of files) {
        if (applied.has(file)) continue;
        const sql = await readFile(join(migrationsDir, file), 'utf8');
        await db.transaction(async (tx) => {
            await tx.exec(sql);
            await tx.query('INSERT INTO schema_migration (name) VALUES ($1)', [file]);
        });
        ran.push(file);
    }

    return ran;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const { openDatabase } = await import('../config.js');
    const db = await openDatabase();
    const ran = await migrate(db);
    console.log(ran.length ? `applied: ${ran.join(', ')}` : 'already up to date');
    await db.close();
}
