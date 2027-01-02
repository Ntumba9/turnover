import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRefusal } from '../src/domain/refusals.js';

test('a refusal is said in words a person holding the phone can act on', () => {
    assert.equal(describeRefusal('item was removed'), 'the room was removed on another phone');
    assert.equal(describeRefusal('unknown item'), 'the room is not on the server any more');
    assert.equal(describeRefusal('item already exists'), 'that room is already on the list');
    assert.equal(describeRefusal('status cannot move from dirty to inspected'), 'a room cannot go straight from dirty to inspected');
    assert.equal(describeRefusal('baseRev must be a non-negative integer'), 'the version this phone sent did not make sense');
});

test('a reason nobody wrote a sentence for is passed on as it came, and nothing is invented', () => {
    assert.equal(describeRefusal('something new'), 'something new');
    assert.equal(describeRefusal('   '), 'the server did not take it');
});
