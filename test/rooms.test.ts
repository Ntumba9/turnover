import assert from 'node:assert/strict';
import test from 'node:test';
import { duplicateOf, sameRoom, statusCounts } from '../src/domain/rooms.js';

const housekeeping2 = { room: 'Room 2', kind: 'housekeeping' as const, serviceDate: '2026-12-30' };

test('the same room is the same name, kind and day', () => {
    assert.ok(sameRoom(housekeeping2, { room: 'room 2 ', kind: 'housekeeping', serviceDate: '2026-12-30' }), 'case and stray spaces do not make a new room');
    assert.ok(!sameRoom(housekeeping2, { room: 'Room 2', kind: 'maintenance', serviceDate: '2026-12-30' }), 'a ticket is not the room');
    assert.ok(!sameRoom(housekeeping2, { room: 'Room 2', kind: 'housekeeping', serviceDate: '2026-12-31' }), 'tomorrow is not today');
    assert.ok(!sameRoom(housekeeping2, { room: 'Room 22', kind: 'housekeeping', serviceDate: '2026-12-30' }), 'Room 22 is its own room');
});

test('a new room finds the one it would duplicate', () => {
    const items = [housekeeping2, { room: 'Room 2', kind: 'maintenance' as const, serviceDate: '2026-12-30' }];
    assert.equal(duplicateOf(items, { room: 'Room 2', kind: 'housekeeping', serviceDate: '2026-12-30' }), items[0]);
    assert.equal(duplicateOf(items, { room: 'Room 2', kind: 'maintenance', serviceDate: '2026-12-30' }), items[1]);
    assert.equal(duplicateOf(items, { room: 'Room 9', kind: 'housekeeping', serviceDate: '2026-12-30' }), undefined);
});

const roomIn = (state: string | null) => ({ fields: state === null ? {} : { status: { value: state } } });

test('the phone counts how many rooms are in each state, worst first', () => {
    const counts = statusCounts([roomIn('ready'), roomIn('dirty'), roomIn('dirty'), roomIn('cleaning'), roomIn('open')]);
    assert.deepEqual(counts, [
        { state: 'dirty', count: 2 },
        { state: 'cleaning', count: 1 },
        { state: 'ready', count: 1 },
        { state: 'open', count: 1 },
    ]);
});

test('a state nobody is in is left out rather than counted as zero', () => {
    assert.deepEqual(statusCounts([roomIn('dirty')]), [{ state: 'dirty', count: 1 }]);
    assert.deepEqual(statusCounts([]), []);
});

test('a room with no status yet is not counted', () => {
    assert.deepEqual(statusCounts([roomIn(null), roomIn('dirty')]), [{ state: 'dirty', count: 1 }]);
});

test('a state the phone does not know is counted last, not dropped', () => {
    const counts = statusCounts([roomIn('invented'), roomIn('dirty')]);
    assert.deepEqual(counts, [
        { state: 'dirty', count: 1 },
        { state: 'invented', count: 1 },
    ]);
});
