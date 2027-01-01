import test from 'node:test';
import assert from 'node:assert/strict';
import { applyScoreAdaptation, restoreScoreAdaptation, sameFit, usesPedal } from '../src/utils/tabAdapter.js';

const B7 = [64, 59, 55, 50, 45, 40, 35];

class Note {
    constructor(staff, string, fret, more) { Object.assign(this, { staff, string, fret, isStringed: true }, more); }
    get stringTuning() { const t = this.staff.stringTuning.tunings; return t[t.length - this.string]; }
    get pitch() { return this.stringTuning + this.fret; }
}

/** A 7-string track; `bars` lists the notes of each bar, one after another, as [string from the lowest, fret, more]. */
function track(bars) {
    const staff = { capo: 0, stringTuning: { tunings: [...B7], name: '', finish() {} } };
    const notes = bars.map((bar) => bar.map(([s, f, more]) => new Note(staff, s, f, more)));
    staff.bars = notes.map((bar) => ({ voices: [{ beats: bar.map((n, i) => ({ playbackStart: i * 960, notes: [n] })) }] }));
    return { name: 'Guitar', staves: [staff], tuning: [...B7], playbackInfo: { program: 29 }, notes };
}
const scoreOf = (tracks, tempo = 120) => ({ tempo, masterBars: tracks[0].notes.map(() => ({ calculateDuration: () => 3840 })), tracks });
const fit = (score, pedal, shown = null) => applyScoreAdaptation(score, { enabled: true, tuningName: 'E Standard', method: 'shift', ...(pedal && { pedal: true }) }, 'guitar', shown);
const pitches = (t) => t.notes.flat().map((n) => n.pitch);
const LOW = [1, 0], HIGH = [3, 2];
const where = (sum) => sum.sections.map((s) => [s.from, s.to, s.semitones]);
const bars = (count, lows) => Array.from({ length: count }, (_, i) => [lows.includes(i) ? LOW : HIGH]);

test('the pedal is pressed where the tab goes below the guitar, and every note keeps its pitch', () => {
    const t = track(bars(8, [3, 4]));
    const before = pitches(t);
    const sum = fit(scoreOf([t]), true);
    assert.deepEqual(where(sum), [[3, 4, -5]]);
    assert.equal(sum.unplayable, 0);
    assert.deepEqual(pitches(t), before);
    assert.deepEqual(t.staves[0].stringTuning.tunings, B7.slice(0, 6)); // the guitar stays in its tuning
    assert.deepEqual([t.notes[3][0].string, t.notes[3][0].fret], [1, 0]);
    const score = { tracks: [t] };
    restoreScoreAdaptation(score, 'guitar');
    assert.deepEqual(pitches(t), before);
    assert.equal(t.notes[3][0].string, 1);
});

test('without a pedal it says what to set one to', () => {
    const sum = fit(scoreOf([track(bars(4, [1]))]));
    assert.equal(sum.sections, undefined);
    assert.deepEqual(sum.pedalFor, { semitones: -5, all: true });
    assert.equal(fit(scoreOf([track(bars(4, []))]), true).pedalFor, undefined);
});

test('the setting comes from the tab, whatever an older saved fit says', () => {
    const sum = applyScoreAdaptation(scoreOf([track(bars(4, [1]))]), { enabled: true, tuningName: 'E Standard', method: 'shift', pedal: -2 }, 'guitar');
    assert.equal(sum.pedal, -5);
    assert.equal(sum.unplayable, 0);
});

test('between two low parts it is let go only when that gains something', () => {
    // [7, 5] is on the top string, which the guitar loses with the pedal down; HIGH keeps its fret there
    const t = (tempo, lows, between = [7, 5]) => {
        const notes = bars(8, lows).map(([n]) => [n === HIGH ? between : n]);
        return where(fit(scoreOf([track(notes)], tempo), true)).map(([a, b]) => [a, b]);
    };
    assert.deepEqual(t(120, [1, 3]), [[1, 3]]); // one bar, 2 s
    assert.deepEqual(t(120, [1, 4]), [[1, 1], [4, 4]]);
    assert.deepEqual(t(240, [1, 4]), [[1, 4]]); // two bars, 2 s
    assert.deepEqual(t(60, [1, 3]), [[1, 1], [3, 3]]); // one bar, 4 s
    assert.deepEqual(t(104, [1, 3], HIGH), [[1, 3]]); // just over 2 s, with the same frets either way
    assert.deepEqual(t(60, [1, 4], HIGH), [[1, 4]]); // two bars, 8 s
    assert.deepEqual(t(60, [1, 5], HIGH), [[1, 1], [5, 5]]); // three bars, 12 s
});

test('NAM Rig shifts the same bars as the pedal', () => {
    for (const between of [HIGH, [7, 5]]) for (const tempo of [60, 104, 240]) for (const lows of [[1, 3], [1, 4], [1, 7]]) {
        const song = () => scoreOf([track(bars(8, lows).map(([n]) => [n === HIGH ? between : n]))], tempo);
        const rig = applyScoreAdaptation(song(), { enabled: true, tuningName: 'E Standard', method: 'sound', sections: true }, 'guitar');
        assert.deepEqual(where(rig), where(fit(song(), true)));
    }
});

test('notes ringing over the bar line keep it down', () => {
    const ring = { isLetRing: true };
    const at = (bar1, bar2) => where(fit(scoreOf([track([[HIGH], [LOW, bar1], [bar2], [HIGH], [HIGH]])], 60), true)).map(([a, b]) => [a, b]);
    assert.deepEqual(at([4, 2, ring], [5, 2, ring]), [[1, 2]]);
    assert.deepEqual(at([4, 2, ring], [5, 2]), [[1, 1]]); // the ringing stops there
    assert.deepEqual(at([4, 2, ring], [4, 4, ring]), [[1, 1]]); // the string is played again
});

test('only the tracks shown count, and the others stay as written', () => {
    const mine = track(bars(8, [1])), other = track(bars(8, [7]));
    const score = scoreOf([mine, other]);
    assert.deepEqual(where(fit(score, true, [0])), [[1, 1, -5]]);
    assert.deepEqual(other.staves[0].stringTuning.tunings, B7);
    assert.deepEqual(where(fit(score, true)), [[1, 1, -5], [7, 7, -5]]);
});

test('a fit is the same only when what its method uses is', () => {
    const shift = { tuningName: 'E Standard', method: 'shift', capo: 'auto' };
    assert.ok(sameFit(shift, { ...shift, capo: 3, sections: true }));
    assert.ok(!sameFit(shift, { ...shift, pedal: true }));
    assert.ok(!sameFit({ ...shift, method: 'sound' }, { ...shift, method: 'sound', sections: true }));
    assert.ok(sameFit(null, null) && !sameFit(shift, null));
    assert.deepEqual([usesPedal(shift), usesPedal({ ...shift, method: 'capo', pedal: true }), usesPedal(null)], [false, false, false]);
});
