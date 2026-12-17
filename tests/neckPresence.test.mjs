// When per-track fretboard necks come and go (src/fretboard/neckPresence.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPresence, shownAt } from '../src/fretboard/neckPresence.js';

// 30 bars of 2 seconds (1000 ticks a second)
const bars = Array.from({ length: 30 }, (_, i) => ({ masterBar: { index: i }, start: i * 2000, end: (i + 1) * 2000 }));
const seconds = (tick) => tick / 1000;
/** A track playing a whole-bar note in each of the listed bars. */
const track = (played) => ({ staves: [{ bars: bars.map((_, i) => ({
    voices: [{ beats: [{ playbackStart: 0, playbackDuration: 2000, notes: played.includes(i) ? [{}] : [] }] }],
})) }] });
const all = bars.map((_, i) => i);
const at = (presence, s, options) => shownAt(presence, s * 1000, options);

test('a neck arrives before its part, on a bar line, and leaves after it', () => {
    const p = buildPresence(bars, [[track(all)], [track([10])]], seconds);   // bar 10 sounds from 20 s to 22 s
    assert.deepEqual(p[1].windows, [[16000, 24000]]);
    assert.deepEqual(at(p, 15.9), [true, false]);
    assert.deepEqual(at(p, 16), [true, true]);
    assert.deepEqual(at(p, 24), [true, false]);
});

test('short rests keep it up, a long one hides it', () => {
    const p = buildPresence(bars, [[track([0, 5, 25])]], seconds);   // 8 s of rest, then 38 s
    assert.equal(p[0].windows.length, 2);
});

test('with every part resting the last necks stay, and before the first those that start', () => {
    const p = buildPresence(bars, [[track([10])], [track([20])]], seconds);
    assert.deepEqual(at(p, 0), [true, false]);
    assert.deepEqual(at(p, 30), [true, false]);
    assert.deepEqual(at(p, 50), [false, true]);
});

test('a short loop keeps every part it plays', () => {
    const p = buildPresence(bars, [[track(all)], [track([10])]], seconds);
    assert.deepEqual(at(p, 2, { seconds, loop: { start: 0, end: 24000 } }), [true, true]);
    assert.deepEqual(at(p, 2, { seconds, loop: { start: 0, end: 40000 } }), [true, false]);
});
