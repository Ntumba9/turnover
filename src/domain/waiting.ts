/**
 * What this phone still owes the server, in words.
 *
 * A picture is queued separately from the changes around it, and for a while the
 * phone only counted the changes: a photograph taken with no signal was invisible
 * in the one line that is supposed to tell the truth about what has not gone yet.
 */

export interface Waiting {
    changes: number;
    pictures: number;
}

function count(amount: number, one: string, many: string): string {
    return `${amount} ${amount === 1 ? one : many}`;
}

/** "2 changes and 1 picture waiting", or nothing at all when the phone owes nothing. */
export function waitingLine(waiting: Waiting): string {
    const parts: string[] = [];
    if (waiting.changes > 0) parts.push(count(waiting.changes, 'change', 'changes'));
    if (waiting.pictures > 0) parts.push(count(waiting.pictures, 'picture', 'pictures'));
    if (parts.length === 0) return '';
    return `${parts.join(' and ')} waiting`;
}
