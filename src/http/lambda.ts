import { seedingEnabled } from '../config.js';
import { connectPg } from '../db/pg.js';
import { migrate } from '../db/migrate.js';
import type { Db } from '../db/types.js';
import { seedDemo } from '../demo/seed.js';
import { createFetchHandler } from './handler.js';
import { sweepOrphanPhotos } from '../sync/photos.js';

/**
 * A fresh database is migrated, and given the fictional rooms unless this is a
 * deployment somebody actually uses. Both steps are idempotent, so a cold start
 * costs one check and a warm instance skips it.
 */
export async function prepareDatabase(db: Db): Promise<Db> {
    await migrate(db);
    if (seedingEnabled()) await seedDemo(db);
    await sweepOrphanPhotos(db);
    return db;
}

/**
 * The whole deployed app: a Postgres database from DATABASE_URL, migrated and
 * seeded, behind the same handler the tests drive. No demo reset route is mounted.
 *
 * PGlite is deliberately not reachable from here: it is a local convenience with a
 * WebAssembly file beside it, and a deployed function has no disk to keep it on. A
 * missing DATABASE_URL is said plainly instead of falling back to something that
 * cannot work.
 */
export async function bootstrap(options: { staticRoot?: string } = {}): Promise<(request: Request) => Promise<Response>> {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    const db = await prepareDatabase(connectPg(url));
    // The deployed function is the public demo: every visitor gets their own rooms.
    // TURNOVER_PUBLIC_DEMO=0 turns that off for a deployment real staff use.
    return createFetchHandler({
        db,
        demo: false,
        publicDemo: process.env.TURNOVER_PUBLIC_DEMO !== '0',
        staticRoot: options.staticRoot ?? `${process.cwd()}/public`,
    });
}
