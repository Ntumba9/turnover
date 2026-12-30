import type { ItemKind } from './fields.js';

/**
 * The one rule about two rooms being the same room, kept out of the browser
 * bundle so it can be tested. A room is the same room when it carries the same
 * name and the same kind on the same day: a maintenance ticket on Room 2 is not
 * the housekeeping job on Room 2, and tomorrow's Room 2 is not today's.
 */
export interface RoomIdentity {
    room: string;
    kind: ItemKind;
    serviceDate: string;
}

export function sameRoom(left: RoomIdentity, right: RoomIdentity): boolean {
    return (
        left.room.trim().toLowerCase() === right.room.trim().toLowerCase() &&
        left.kind === right.kind &&
        left.serviceDate === right.serviceDate
    );
}

/** The room already on the list that a new one would duplicate, if there is one. */
export function duplicateOf<T extends RoomIdentity>(items: T[], wanted: RoomIdentity): T | undefined {
    return items.find((item) => sameRoom(item, wanted));
}
