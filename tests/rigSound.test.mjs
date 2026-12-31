import test from 'node:test';
import assert from 'node:assert/strict';
import { applyScoreAdaptation, restoreScoreAdaptation, soundFit } from '../src/utils/tabAdapter.js';

// Open strings, highest first
const E = [64, 59, 55, 50, 45, 40], B7 = [...E, 35], E8 = [...B7, 28];

test('a whole tuning moved is covered by the shift', () => {
    assert.deepEqual(soundFit(E, E, 40), { semitones: 0, retune: [], refinger: false });
    assert.deepEqual(soundFit(E, E.map((n) => n - 2), 38), { semitones: -2, retune: [], refinger: false });
});

test('a drop tuning asks for one string to be retuned', () => {
    assert.deepEqual(soundFit(E, [64, 59, 55, 50, 45, 38], 38), { semitones: 0, retune: [[6, -2]], refinger: false });
});

test('strings the guitar lacks shift it far enough for the lowest note, and no further', () => {
    assert.deepEqual(soundFit(B7, E8, 28), { semitones: -7, retune: [], refinger: true });
    assert.deepEqual(soundFit(B7, E8, 32), { semitones: -3, retune: [], refinger: true });
    assert.deepEqual(soundFit(E, B7, 35), { semitones: -5, retune: [], refinger: true });
});

test('extra strings that are never played change nothing', () => {
    assert.deepEqual(soundFit(B7, E8, 35), { semitones: 0, retune: [], refinger: false });
});

test('an 8-string riff on a 7-string moves to the lowest string at the same frets', () => {
    const notes = [0, 1, 3].map((fret) => ({ string: 1, fret, isStringed: true }));
    const staff = {
        bars: [{ voices: [{ beats: notes.map((n, i) => ({ playbackStart: i * 960, notes: [n] })) }] }],
        capo: 0,
        stringTuning: { tunings: [...E8], name: 'Drop E', finish() {} }
    };
    const score = { tracks: [{ name: 'Guitar', staves: [staff], tuning: [...E8], playbackInfo: {} }] };
    const sum = applyScoreAdaptation(score, { enabled: true, tuningName: '7-String Standard', method: 'sound' }, 'guitar');
    assert.equal(sum.soundShift, -7);
    assert.deepEqual(staff.stringTuning.tunings, B7.map((n) => n - 7));
    assert.deepEqual(staff.bars[0].voices[0].beats.map((b) => [b.notes[0].string, b.notes[0].fret]), [[1, 0], [1, 1], [1, 3]]);
    restoreScoreAdaptation(score, 'guitar');
    assert.deepEqual(staff.stringTuning.tunings, E8);
});
