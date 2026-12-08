import test from 'node:test';
import assert from 'node:assert/strict';
import { firstNotePos, pinLeadIn } from '../../src/audioSync/leadIn.js';

// Three 4/4 bars at 82; the first is rests up to its last eighth
const bar = { calculateDuration: () => 3840 };
const beat = (playbackStart, isRest = false) => ({ playbackStart, isRest, isEmpty: false });
const scoreWith = (beats) => ({ tempo: 82, masterBars: [bar, bar, bar], tracks: [{ staves: [{ bars: [{ voices: [{ beats }] }] }] }] });
const score = scoreWith([beat(0, true), beat(1920, true), beat(2880, true), beat(3360)]);
const point = (barIndex, timeMs, pos = 0) => ({ barIndex, occurrence: 0, pos, timeMs });

test('the first note of the opening bar', () => {
    assert.equal(firstNotePos(score), 0.875);
    assert.equal(firstNotePos(scoreWith([beat(0, true)])), 0);
});

test('a recording that starts at the first note is pinned to it', () => {
    const points = [point(0, 0), point(1, 440), point(2, 3440)];
    assert.deepEqual(pinLeadIn(score, points), [point(0, 0, 0.875), ...points.slice(1)]);
});

test('points that already play the opening bar at a likely tempo are kept', () => {
    const points = [point(0, 0), point(1, 2900), point(2, 5900)];
    assert.equal(pinLeadIn(score, points), points);
});

test('a recording with some of the rests in it is kept, since the first note is not where it starts', () => {
    const points = [point(0, 0), point(1, 1400), point(2, 4400)];
    assert.equal(pinLeadIn(score, points), points);
});

test('a bar that opens on a note, or a recording with silence before it, is kept', () => {
    const fast = [point(0, 0), point(1, 440), point(2, 3440)];
    assert.equal(pinLeadIn(scoreWith([beat(0)]), fast), fast);
    const later = [point(0, 200), point(1, 640), point(2, 3640)];
    assert.equal(pinLeadIn(score, later), later);
});
