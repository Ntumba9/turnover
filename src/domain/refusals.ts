/**
 * What the server said, in the words the person holding the phone needs.
 *
 * A write is normally applied or held as a decision. A refusal is the server
 * saying no: the room went on another phone, the status cannot move that way, the
 * field is not one this kind of room carries. The phone used to write the server's
 * own phrase into its panel, which says nothing to a housekeeper in a corridor.
 */

const SENTENCES: Record<string, string> = {
    'item was removed': 'the room was removed on another phone',
    'unknown item': 'the room is not on the server any more',
    'item already exists': 'that room is already on the list',
};

export function describeRefusal(reason: string): string {
    const said = reason.trim();
    if (said === '') return 'the server did not take it';
    const known = SENTENCES[said];
    if (known !== undefined) return known;
    const moved = /^status cannot move from (\S+) to (\S+)$/.exec(said);
    if (moved) return `a room cannot go straight from ${moved[1]} to ${moved[2]}`;
    if (/^base(Rev)? must be a non-negative integer$/.test(said)) return 'the version this phone sent did not make sense';
    return said;
}
