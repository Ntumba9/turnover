import assert from 'node:assert/strict';
import test from 'node:test';
import { pruneRemoved, REMOVED_KEEP, type RemovedRoom } from '../src/domain/removed.js';

const NOW = new Date('2027-01-01T15:00:00.000Z');

function entry(itemId: string, at: string): RemovedRoom {
    return { itemId, room: `Room ${itemId}`, kind: 'housekeeping', actor: 'Nomsa', at };
}

test('the newest removals are kept, newest first', () => {
    const kept = pruneRemoved(
        [entry('a', '2026-12-31T08:00:00.000Z'), entry('b', '2027-01-01T09:00:00.000Z'), entry('c', '2026-12-30T18:00:00.000Z')],
        NOW,
    );
    assert.deepEqual(kept.map((row) => row.itemId), ['b', 'a', 'c']);
});

test('a removal older than a week is dropped: that is not what a housekeeper is looking for', () => {
    const kept = pruneRemoved(
        [entry('old', '2026-12-20T09:00:00.000Z'), entry('fresh', '2026-12-29T09:00:00.000Z')],
        NOW,
    );
    assert.deepEqual(kept.map((row) => row.itemId), ['fresh']);
});

test('the list stops at thirty rooms', () => {
    const many = Array.from({ length: REMOVED_KEEP + 5 }, (_, index) =>
        entry(`r${index}`, new Date(NOW.getTime() - index * 60_000).toISOString()),
    );
    const kept = pruneRemoved(many, NOW);
    assert.equal(kept.length, REMOVED_KEEP);
    assert.equal(kept[0]?.itemId, 'r0');
    assert.equal(kept.at(-1)?.itemId, `r${REMOVED_KEEP - 1}`);
});

test('a removal with a timestamp this phone cannot read is kept rather than lost', () => {
    const kept = pruneRemoved([entry('odd', 'not a date')], NOW);
    assert.deepEqual(kept.map((row) => row.itemId), ['odd']);
});
