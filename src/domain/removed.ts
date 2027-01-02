/**
 * The rooms a phone can still put back.
 *
 * A removal keeps the row, so any removed room can be restored. What limits the
 * Removed list is the phone: it would grow for the life of the device, and a room
 * removed in March is not something a housekeeper is looking for. The newest few
 * are kept, and nothing older than a week.
 */

export interface RemovedRoom {
    itemId: string;
    room: string;
    kind: string;
    actor: string;
    at: string;
    /** The day the room was on. Missing on entries written before the phone kept it. */
    serviceDate?: string;
}

export const REMOVED_KEEP = 30;
export const REMOVED_DAYS = 7;

/** Newest first, at most REMOVED_KEEP, nothing older than REMOVED_DAYS. */
export function pruneRemoved(entries: RemovedRoom[], now: Date): RemovedRoom[] {
    const oldest = now.getTime() - REMOVED_DAYS * 24 * 60 * 60 * 1000;
    return entries
        .filter((entry) => {
            const at = Date.parse(entry.at);
            // A timestamp this phone cannot read is kept: losing a way back is worse than a stale row.
            return Number.isNaN(at) || at >= oldest;
        })
        .sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0))
        .slice(0, REMOVED_KEEP);
}
