import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOnsets, buildPositions, playedPosition, loopTicks, upcomingGroups, upcomingPosition, packRows } from '../src/fretboard/lookAhead.js';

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

test('paused, the next three new frets show, leaving out lit and repeated ones', () => {
    const t = track(0, [beat(0, note(1, 1)), beat(480, note(1, 1)), beat(960, note(1, 2)), beat(1440, note(1, 2)),
        beat(1920, note(1, 0)), beat(2400, note(1, 4)), beat(2880, note(1, 5))]);
    const groups = upcomingGroups(buildOnsets(played(0), [t], 6), { tick: 0, lit: new Set(['1:1']) });
    assert.deepEqual(frets(groups), [[2], [0], [4]]);
});

test('playing, notes show within a second and a half, and always the next one', () => {
    const onsets = buildOnsets(played(0, 1, 2), [track(0, [beat(0, note(1, 1))], [], [beat(960, note(1, 7)), beat(1920, note(1, 8))])], 6);
    const clock = (now) => (tick) => (tick - now) / 1920; // 1920 ticks a second
    assert.deepEqual(frets(upcomingGroups(onsets, { tick: 0, secondsTo: clock(0) })), [[7]]);
    assert.deepEqual(frets(upcomingGroups(onsets, { tick: 0, secondsTo: clock(7000) })), [[7], [8]]);
});

test('a loop wraps to its start and shows nothing past its end', () => {
    const bars = played(0, 1, 2);
    const onsets = buildOnsets(bars, [track(0, [beat(0, note(1, 1))], [beat(0, note(1, 2))], [beat(0, note(1, 3))])], 6);
    const loop = loopTicks(bars, 0, 1);
    assert.deepEqual(loop, { start: 0, end: 7680 });
    // Fret 2, sounding now, comes round again a loop later (on the neck it is lit, so left out); fret 3 never does
    assert.deepEqual(frets(upcomingGroups(onsets, { tick: 3840, loop })), [[1], [2]]);
});

test('a repeated bar resolves to the pass nearest the given tick', () => {
    const bars = played(0, 0, 1);
    assert.equal(playedPosition(bars, 0, 960, 0), 960);
    assert.equal(playedPosition(bars, 0, 960, 5000), 4800);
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

test('hand bars share a row unless their frets overlap', () => {
    const packed = packRows([{ lo: 1, hi: 4 }, { lo: 5, hi: 5 }, { lo: 3, hi: 6 }, { lo: 9, hi: 12 }]);
    assert.equal(packed.rows, 2);
    assert.deepEqual(packed.moves.map(m => m.row), [0, 0, 1, 0]);
});
