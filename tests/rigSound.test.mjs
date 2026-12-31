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

test('a note on strings the guitar lacks shifts it to the tab\'s tuning, never part of the way', () => {
    assert.deepEqual(soundFit(B7, E8, 28), { semitones: -7, retune: [], refinger: true });
    assert.deepEqual(soundFit(B7, E8, 32), { semitones: -7, retune: [], refinger: true });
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

class Note {
    constructor(staff, string, fret) { Object.assign(this, { staff, string, fret, isStringed: true }); }
    get stringTuning() { const t = this.staff.stringTuning.tunings; return t[t.length - this.string]; }
}

test('by bar, only the low one is shifted and rewritten, and every note keeps its pitch', () => {
    const staff = { capo: 0, stringTuning: { tunings: [...E8], name: 'Drop E', finish() {} } };
    // strings counted from the lowest: an open-string chord up high, then a riff on the 8th string
    const chord = [[5, 9], [7, 0], [8, 0]].map(([s, f]) => new Note(staff, s, f));
    const riff = [0, 3].map((f) => new Note(staff, 1, f));
    staff.bars = [[chord], riff.map((n) => [n])].map((beats) => ({ voices: [{ beats: beats.map((notes, i) => ({ playbackStart: i * 960, notes })) }] }));
    const score = { masterBars: [{ section: {} }, { section: {} }], tracks: [{ name: 'Guitar', staves: [staff], tuning: [...E8], playbackInfo: {} }] };
    const sounded = () => [...chord, ...riff].map((n) => n.stringTuning + n.fret);
    const before = sounded();
    const sum = applyScoreAdaptation(score, { enabled: true, tuningName: '7-String Standard', method: 'sound', sections: true }, 'guitar');
    assert.equal(sum.soundShift, 0);
    assert.deepEqual(sum.sections, [{ from: 1, to: 1, semitones: -7 }]);
    assert.deepEqual(chord.map((n) => [n.string, n.fret]), [[4, 9], [6, 0], [7, 0]]);
    assert.deepEqual(riff.map((n) => [n.string, n.fret]), [[1, 0], [1, 3]]);
    assert.deepEqual(sounded(), before);
    restoreScoreAdaptation(score, 'guitar');
    assert.deepEqual(sounded(), before);
    assert.deepEqual([...chord, ...riff].map((n) => n.string), [5, 7, 8, 1, 1]);
});

/** Which bars (from 0) are shifted for a song with low notes in `lows`, sections starting at `starts`. */
function shifted(count, lows, starts = [], tie = null) {
    const staff = { capo: 0, stringTuning: { tunings: [...E8], name: 'Drop E', finish() {} } };
    const notes = Array.from({ length: count }, (_, i) => new Note(staff, lows.includes(i) ? 1 : 4, 2));
    if (tie !== null) Object.assign(notes[tie], { isTieDestination: true, tieOrigin: notes[tie - 1] });
    staff.bars = notes.map((n) => ({ voices: [{ beats: [{ playbackStart: 0, notes: [n] }] }] }));
    const score = { masterBars: notes.map((_, i) => (i === 0 || starts.includes(i) ? { section: {} } : {})), tracks: [{ name: 'Guitar', staves: [staff], tuning: [...E8], playbackInfo: {} }] };
    return applyScoreAdaptation(score, { enabled: true, tuningName: '7-String Standard', method: 'sound', sections: true }, 'guitar').sections.map((s) => [s.from, s.to]);
}

test('the shift comes and goes two bars at a time, counted from the section', () => {
    assert.deepEqual(shifted(8, [3]), [[2, 3]]); // the second bar of a pair takes the first
    assert.deepEqual(shifted(8, [0, 2, 4]), [[0, 5]]); // a two-bar riff three times stays down throughout
    assert.deepEqual(shifted(8, [4], [3]), [[3, 4]]); // pairs restart with a section
    assert.deepEqual(shifted(8, [6], [3]), [[5, 7]]); // an odd bar out joins the pair before it
});

test('no single bar is let go between two shifted ones, and a tie carries the shift on', () => {
    assert.deepEqual(shifted(8, [0, 3], [3]), [[0, 4]]);
    assert.deepEqual(shifted(8, [1], [], 2), [[0, 2]]);
});
