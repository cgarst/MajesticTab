import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOnsets, buildPositions, playedPosition, loopTicks, upcomingGroups, upcomingPosition } from '../src/fretboard/lookAhead.js';

const note = (string, fret, extra = {}) => ({ string, fret, ...extra });
const beat = (playbackStart, ...notes) => ({ playbackStart, notes });
const track = (index, ...bars) => ({ index, staves: [{ bars: bars.map(beats => ({ voices: [{ beats }] })) }] });
// Played bars of 3840 ticks, in the order given (a repeat lists a bar twice)
const played = (...indexes) => indexes.map((index, i) => ({ masterBar: { index }, start: i * 3840, end: (i + 1) * 3840 }));
const frets = (groups) => groups.map(g => g.map(n => n.fret));

test('onsets follow play order through a repeat, skipping ties, rests and strings off the neck', () => {
    const t = track(0, [beat(0, note(1, 3)), beat(960), beat(1920, note(1, 3, { isTieDestination: true }), note(9, 1))], [beat(0, note(2, 5))]);
    const onsets = buildOnsets(played(0, 0, 1), [t], 6);
    assert.deepEqual(onsets.map(o => o.tick), [0, 3840, 7680]);
});

test('tracks struck together share an onset', () => {
    const onsets = buildOnsets(played(0), [track(0, [beat(0, note(1, 3))]), track(1, [beat(0, note(2, 5))])], 6);
    assert.equal(onsets.length, 1);
    assert.deepEqual(onsets[0].notes.map(n => n.trackIndex), [0, 1]);
});

test('up to three new frets within a bar, leaving out lit and repeated ones', () => {
    const t = track(0, [beat(0, note(1, 1)), beat(480, note(1, 1)), beat(960, note(1, 2)), beat(1440, note(1, 2)),
        beat(1920, note(1, 0)), beat(2400, note(1, 4)), beat(2880, note(1, 5))]);
    const groups = upcomingGroups(buildOnsets(played(0), [t], 6), { tick: 0, barLength: 3840, lit: new Set(['1:1']) });
    assert.deepEqual(frets(groups), [[2], [0], [4]]);
});

test('the next note shows however far off, but no later ones beyond a bar', () => {
    const onsets = buildOnsets(played(0, 1, 2), [track(0, [beat(0, note(1, 1))], [], [beat(960, note(1, 7)), beat(1920, note(1, 8))])], 6);
    assert.deepEqual(frets(upcomingGroups(onsets, { tick: 0, barLength: 3840 })), [[7]]);
});

test('a loop wraps to its start and shows nothing past its end', () => {
    const bars = played(0, 1, 2);
    const onsets = buildOnsets(bars, [track(0, [beat(0, note(1, 1))], [beat(0, note(1, 2))], [beat(0, note(1, 3))])], 6);
    const loop = loopTicks(bars, 0, 1);
    assert.deepEqual(loop, { start: 0, end: 7680 });
    assert.deepEqual(frets(upcomingGroups(onsets, { tick: 3840, barLength: 3840, loop })), [[1]]);
});

test('a repeated bar resolves to the pass nearest the given tick', () => {
    const bars = played(0, 0, 1);
    assert.equal(playedPosition(bars, 0, 960, 0).tick, 960);
    assert.equal(playedPosition(bars, 0, 960, 5000).tick, 4800);
    assert.equal(playedPosition(bars, 5, 0), null);
});

test('hand positions span four frets, ignore open strings and follow one track', () => {
    const lead = track(0, [beat(0, note(1, 5)), beat(960, note(2, 8)), beat(1440, note(1, 0)), beat(1920, note(1, 10)), beat(2880, note(1, 12))]);
    const other = track(1, [beat(480, note(1, 1))]);
    const positions = buildPositions(buildOnsets(played(0), [lead, other], 6), 0);
    assert.deepEqual(positions.map(p => [p.tick, p.lo, p.hi]), [[0, 5, 8], [1920, 10, 12]]);
    assert.deepEqual(upcomingPosition(positions, { tick: 960 }), { lo: 10, hi: 12 });
    assert.equal(upcomingPosition(positions, { tick: 2880 }), null);
});

test('while playing a hand move shows only in its last second and a half; paused it always shows', () => {
    const positions = [{ tick: 0, lo: 1, hi: 1 }, { tick: 11520, lo: 12, hi: 12 }];
    const clock = (now) => (tick) => (tick - now) / 1920; // 1920 ticks a second
    assert.equal(upcomingPosition(positions, { tick: 0, secondsTo: clock(0) }), null);
    // The same struck note, held: the move comes due as time passes
    assert.deepEqual(upcomingPosition(positions, { tick: 0, secondsTo: clock(8700) }), { lo: 12, hi: 12 });
    assert.deepEqual(upcomingPosition(positions, { tick: 0 }), { lo: 12, hi: 12 });
});

test('a move reached by going round a loop is timed the long way', () => {
    const positions = [{ tick: 0, lo: 1, hi: 1 }, { tick: 3840, lo: 9, hi: 9 }];
    const loop = { start: 0, end: 7680 };
    const clock = (now) => (tick) => (tick - now) / 1920;
    assert.equal(upcomingPosition(positions, { tick: 3840, loop, secondsTo: clock(3840) }), null);
    assert.deepEqual(upcomingPosition(positions, { tick: 3840, loop, secondsTo: clock(5760) }), { lo: 1, hi: 1 });
});
