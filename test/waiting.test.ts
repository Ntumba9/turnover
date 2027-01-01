import assert from 'node:assert/strict';
import test from 'node:test';
import { waitingLine } from '../src/domain/waiting.js';

test('the waiting line counts changes and pictures, and says nothing when there is nothing', () => {
    assert.equal(waitingLine({ changes: 0, pictures: 0 }), '');
    assert.equal(waitingLine({ changes: 1, pictures: 0 }), '1 change waiting');
    assert.equal(waitingLine({ changes: 3, pictures: 0 }), '3 changes waiting');
    assert.equal(waitingLine({ changes: 0, pictures: 1 }), '1 picture waiting');
    assert.equal(waitingLine({ changes: 0, pictures: 2 }), '2 pictures waiting');
    assert.equal(waitingLine({ changes: 2, pictures: 1 }), '2 changes and 1 picture waiting');
    assert.equal(waitingLine({ changes: 1, pictures: 3 }), '1 change and 3 pictures waiting');
});
