import { urgencyBadge } from '../src/domain/fields.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { duplicateOf, onlyMine, sameRoom, statusCounts, unfinishedOn } from '../src/domain/rooms.js';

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

const assigned = (room: string, person: string | null) => ({ room, fields: { assignee: { value: person } } });

test('a phone shows only the rooms assigned to its owner', () => {
    const items = [assigned('Room 1', 'Nomsa'), assigned('Room 2', 'Lerato'), assigned('Room 3', null), assigned('Room 4', 'Nomsa')];
    assert.deepEqual(onlyMine(items, 'Nomsa').map((item) => item.room), ['Room 1', 'Room 4']);
});

test('names are matched the way people type them, not byte for byte', () => {
    const items = [assigned('Room 1', ' nomsa ')];
    assert.deepEqual(onlyMine(items, 'Nomsa').map((item) => item.room), ['Room 1']);
});

test('a phone with no owner claims nothing rather than everything', () => {
    assert.deepEqual(onlyMine([assigned('Room 1', 'Nomsa')], '  '), []);
});

test('only a maintenance ticket shows its urgency, and only when it is not normal', () => {
    assert.equal(urgencyBadge('maintenance', 'urgent'), 'Urgent');
    assert.equal(urgencyBadge('maintenance', 'low'), 'Low');
    assert.equal(urgencyBadge('maintenance', 'normal'), null);
    assert.equal(urgencyBadge('maintenance', undefined), null);
    assert.equal(urgencyBadge('housekeeping', 'urgent'), null, 'a room has no urgency to show');
});

test('what the day before did not finish is the rooms somebody still has work on', () => {
    const rooms = [
        { room: 'Room 11', serviceDate: '2026-12-30', fields: { status: { value: 'dirty' } } },
        { room: 'Room 6', serviceDate: '2026-12-30', fields: { status: { value: 'cleaning' } } },
        { room: 'Room 2', serviceDate: '2026-12-30', fields: { status: { value: 'ready' } } },
        { room: 'Room 3', serviceDate: '2026-12-30', fields: { status: { value: 'inspected' } } },
        { room: 'Room 4', serviceDate: '2026-12-29', fields: { status: { value: 'dirty' } } },
        { room: 'Room 5', serviceDate: '2026-12-30', fields: { status: { value: 'open' } } },
    ];
    assert.deepEqual(
        unfinishedOn(rooms, '2026-12-30').map((room) => room.room),
        ['Room 5', 'Room 6', 'Room 11'],
        'finished rooms are left out, another day is left out, and the rooms are in door order',
    );
    assert.deepEqual(unfinishedOn(rooms, '2026-12-28'), [], 'a day nobody worked says nothing');
});
