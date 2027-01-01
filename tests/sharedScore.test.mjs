// Run with: node --test tests/sharedScore.test.mjs
// A score opening in the reader is parsed once: the readers before it share the parse, and the reader takes it away.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readScore, takeScore } from '../src/utils/sharedScore.js';

const fake = () => {
    const alphaTab = { parses: 0, Settings: class {}, importer: { ScoreLoader: { loadScoreFromBytes: (bytes) => { alphaTab.parses++; if (!bytes.length) throw new Error('No compatible importer found for file'); return { first: bytes[0] }; } } } };
    return alphaTab;
};

test('the same file is parsed once for its readers and the reader that opens it', () => {
    const at = fake();
    const score = readScore(at, new Uint8Array([1, 2, 3]));
    assert.equal(readScore(at, new Uint8Array([1, 2, 3])), score, 'equal bytes in another array are the same file');
    assert.equal(takeScore(at, new Uint8Array([1, 2, 3])), score);
    assert.equal(at.parses, 1);
});

test('a score that was taken is not given to anyone else, as its owner changes it', () => {
    const at = fake();
    const taken = takeScore(at, new Uint8Array([4]));
    assert.notEqual(readScore(at, new Uint8Array([4])), taken);
    assert.equal(at.parses, 2);
    takeScore(at, new Uint8Array([4]));
});

test('another file is never given the held score, and a file that fails leaves nothing behind', () => {
    const at = fake();
    assert.equal(readScore(at, new Uint8Array([5, 1])).first, 5);
    assert.equal(readScore(at, new Uint8Array([6, 1])).first, 6);
    assert.throws(() => takeScore(at, new Uint8Array([])), /No compatible importer/);
    assert.equal(takeScore(at, new Uint8Array([6, 1])).first, 6);
    assert.equal(at.parses, 4);
});

test('a score nothing opens is let go', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const at = fake();
    const first = readScore(at, new Uint8Array([7]));
    t.mock.timers.tick(10000);
    assert.notEqual(readScore(at, new Uint8Array([7])), first);
    takeScore(at, new Uint8Array([7]));
});
