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

/** The states a day's list is in, worst first, so the phone can say what is left. */
const STATE_ORDER = ['dirty', 'cleaning', 'ready', 'inspected', 'open', 'in_progress', 'blocked', 'done'];

export interface StatusCount {
    state: string;
    count: number;
}

/**
 * How many rooms sit in each state. A list of twenty rooms says nothing at a
 * glance about how much work is left; four numbers do. States nobody is in are
 * left out rather than printed as zero, and a state the phone does not know is
 * counted at the end rather than dropped.
 */
export function statusCounts(items: { fields: { status?: { value?: unknown } } }[]): StatusCount[] {
    const counts = new Map<string, number>();
    for (const item of items) {
        const state = String(item.fields.status?.value ?? '');
        if (state === '') continue;
        counts.set(state, (counts.get(state) ?? 0) + 1);
    }
    const rank = (state: string) => {
        const at = STATE_ORDER.indexOf(state);
        return at === -1 ? STATE_ORDER.length : at;
    };
    return [...counts.entries()]
        .map(([state, count]) => ({ state, count }))
        .sort((left, right) => rank(left.state) - rank(right.state) || left.state.localeCompare(right.state));
}

/** The rooms on a list that are somebody's, for the phone that belongs to them. */
export function onlyMine<T extends { fields: { assignee?: { value?: unknown } } }>(items: T[], person: string): T[] {
    const name = person.trim().toLowerCase();
    if (name === '') return [];
    return items.filter((item) => String(item.fields.assignee?.value ?? '').trim().toLowerCase() === name);
}

/** The states that mean the room was not finished: somebody still has work on it. */
const UNFINISHED = new Set(['dirty', 'cleaning', 'open', 'in_progress', 'blocked']);

/**
 * What the day before did not finish. A room belongs to its day, so one nobody got
 * to does not follow itself forward; the first thing a manager needs in the morning
 * is that it is still there. Same rule as the board's, so the two screens agree.
 */
export function unfinishedOn<T extends { room: string; serviceDate: string; fields: { status?: { value?: unknown } } }>(
    items: T[],
    day: string,
): T[] {
    return items
        .filter((item) => item.serviceDate === day && UNFINISHED.has(String(item.fields.status?.value ?? '')))
        .sort((left, right) => left.room.localeCompare(right.room, undefined, { numeric: true }));
}
