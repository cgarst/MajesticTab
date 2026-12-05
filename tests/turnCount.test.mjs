// Run with: node --test tests/turnCount.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { countFor, nextLine } from '../src/utils/turnCount.js';

// Bars 0 and 1 on line A, 2 and 3 on line B; played 0 1 0 1 2 3 (the first line repeats)
const bars = [0, 1, 0, 1, 2, 3].map((barIndex, i) => ({ barIndex, startTick: i * 100, endTick: (i + 1) * 100 }));
const lineOf = (b) => (b < 2 ? 'A' : 'B');

test('the line is left where a bar of another line comes next in play order, repeats included', () => {
    assert.deepEqual(nextLine(bars, 0, lineOf), { barIndex: 2, atTick: 400 });
    assert.deepEqual(nextLine(bars, 3, lineOf), { barIndex: 2, atTick: 400 });
    assert.equal(nextLine(bars, 5, lineOf), null);
});

test('a practice loop turns back to its start, and one inside a line never leaves it', () => {
    assert.deepEqual(nextLine(bars, 4, lineOf, { first: 0, last: 5 }), { barIndex: 0, atTick: 600 });
    assert.equal(nextLine(bars, 0, lineOf, { first: 0, last: 1 }), null);
});

test('the count shows for the last three seconds only', () => {
    assert.deepEqual([4, 3, 2.1, 0.2, 0, -1].map(countFor), [0, 3, 3, 1, 0, 0]);
});
