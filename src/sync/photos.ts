import type { Db } from '../db/types.js';

/**
 * Pictures nobody points at, cleared out.
 *
 * A photo arrives before the field that points at it, so for a moment every
 * picture is unreferenced. If the phone that sent it never gets to write the field
 * (the app is killed, the room is removed between the two), that picture sits in
 * the database for ever: nothing points at it, nothing shows it, and nothing was
 * ever going to delete it.
 *
 * A day is long enough that a picture on its way is never swept, and short enough
 * that a leak does not grow. A picture a field points at is kept, and so is one a
 * change mentions, because a room's record shows the picture that was added even
 * after it was replaced.
 */
export async function sweepOrphanPhotos(db: Db, olderThan = '1 day'): Promise<number> {
    const swept = await db.query<{ id: string }>(
        `DELETE FROM photo p
         WHERE p.created_at < now() - $1::interval
           AND NOT EXISTS (
               SELECT 1 FROM work_item_field f WHERE f.field = 'photo' AND f.value = to_jsonb(p.id::text)
           )
           AND NOT EXISTS (
               SELECT 1 FROM change c WHERE c.field = 'photo' AND c.value = to_jsonb(p.id::text)
           )
         RETURNING p.id`,
        [olderThan],
    );

    return swept.rows.length;
}
