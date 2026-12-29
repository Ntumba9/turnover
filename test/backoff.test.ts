import assert from 'node:assert/strict';
import test from 'node:test';
import { FIRST_RETRY_MS, MAX_RETRY_MS, nextRetry, retryLine } from '../src/outbox/backoff.js';

test('the phone waits two seconds, then doubles, then stops growing at half a minute', () => {
    const waits: number[] = [];
    let wait = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
        wait = nextRetry(wait);
        waits.push(wait);
    }
    assert.deepEqual(waits, [2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
    assert.equal(waits[0], FIRST_RETRY_MS);
    assert.equal(waits[waits.length - 1], MAX_RETRY_MS);
});

test('a successful sync puts the phone back to the first wait', () => {
    // The app passes 0 after a success, which is the same as never having failed.
    assert.equal(nextRetry(0), FIRST_RETRY_MS);
});

test('the line it shows says how long the wait is, in whole seconds', () => {
    assert.equal(retryLine(2000), 'Trying again in 2 seconds.');
    assert.equal(retryLine(1000), 'Trying again in 1 second.');
    assert.equal(retryLine(30000), 'Trying again in 30 seconds.');
    assert.equal(retryLine(0), 'Trying again in 1 second.', 'never says zero seconds');
});
