import { dayIn } from '../src/demo/seed.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { addDays, isIsoDay, shouldFollowToday, todayIso } from '../src/domain/days.js';

test('a day later is the next day, across months and years', () => {
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-02-28', 1), '2026-03-01');
    assert.equal(addDays('2028-02-28', 1), '2028-02-29', 'a leap year has its extra day');
    assert.equal(addDays('2026-12-01', -1), '2026-11-30');
    assert.equal(addDays('2026-12-31', 0), '2026-12-31');
});

test('the day a phone is on does not move with the clock', () => {
    // Late evening in a timezone ahead of UTC: a UTC conversion would call this tomorrow.
    const lateEvening = new Date('2026-12-31T23:30:00+02:00');
    assert.equal(todayIso(lateEvening), '2026-12-31');
    // Early morning behind UTC: a UTC conversion would call this yesterday.
    const earlyMorning = new Date('2026-12-31T01:00:00-08:00');
    assert.equal(todayIso(earlyMorning), '2026-12-31');
});

test('only a plain day is a day', () => {
    assert.ok(isIsoDay('2026-12-31'));
    assert.ok(!isIsoDay('31 December'));
    assert.ok(!isIsoDay('2026-12-31T10:00:00Z'));
    assert.ok(!isIsoDay('2026-13-01'));
});

test('a phone open past midnight moves itself to the new day', () => {
    assert.equal(shouldFollowToday(null, '2026-12-31', '2027-01-01'), true);
});

test('a phone showing the day somebody picked stays on it', () => {
    assert.equal(shouldFollowToday('2026-12-30', '2026-12-31', '2027-01-01'), false);
});

test('nothing moves while the date is the same', () => {
    assert.equal(shouldFollowToday(null, '2027-01-01', '2027-01-01'), false);
});

test('the demo seeds the lodge day, not the server day', () => {
    // One in the morning in Johannesburg is still the evening before in UTC.
    const justAfterMidnight = new Date('2027-01-01T22:20:00.000Z');
    assert.equal(dayIn(justAfterMidnight, 'Africa/Johannesburg'), '2027-01-02');
    assert.equal(dayIn(justAfterMidnight, 'UTC'), '2027-01-01');
    assert.equal(dayIn(new Date('2027-01-02T09:00:00.000Z'), 'Africa/Johannesburg'), '2027-01-02');
});
