import assert from 'node:assert/strict';
import test from 'node:test';
import { duplicateOf, sameRoom } from '../src/domain/rooms.js';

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
