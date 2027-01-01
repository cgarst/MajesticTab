import test from 'node:test';
import assert from 'node:assert/strict';
import { applyScoreAdaptation, pedalOf, restoreScoreAdaptation, sameFit } from '../src/utils/tabAdapter.js';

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
const fit = (score, pedal, shown = null) => applyScoreAdaptation(score, { enabled: true, tuningName: 'E Standard', method: 'shift', ...(pedal && { pedal }) }, 'guitar', shown);
const pitches = (t) => t.notes.flat().map((n) => n.pitch);
const LOW = [1, 0], HIGH = [3, 2];
const where = (sum) => sum.sections.map((s) => [s.from, s.to, s.semitones]);
const bars = (count, lows) => Array.from({ length: count }, (_, i) => [lows.includes(i) ? LOW : HIGH]);

test('the pedal is pressed where the tab goes below the guitar, and every note keeps its pitch', () => {
    const t = track(bars(8, [3, 4]));
    const before = pitches(t);
    const sum = fit(scoreOf([t]), -5);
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

test('without a pedal it says what one would have to be set to', () => {
    const sum = fit(scoreOf([track(bars(4, [1]))]));
    assert.equal(sum.sections, undefined);
    assert.deepEqual(sum.pedalFor, { semitones: -5, all: true });
    assert.equal(fit(scoreOf([track(bars(4, []))]), -5).pedalFor, undefined);
});

test('a pedal that reaches none of the low notes is not pressed', () => {
    const sum = fit(scoreOf([track(bars(4, [1]))]), -2);
    assert.equal(sum.pedal, undefined);
    assert.ok(sum.unplayable > 0);
});

test('it is held through a gap of two seconds, and let go for a longer one', () => {
    const t = (tempo, lows) => where(fit(scoreOf([track(bars(8, lows))], tempo), -5)).map(([a, b]) => [a, b]);
    assert.deepEqual(t(120, [1, 3]), [[1, 3]]); // one bar, 2 s
    assert.deepEqual(t(120, [1, 4]), [[1, 1], [4, 4]]);
    assert.deepEqual(t(240, [1, 4]), [[1, 4]]); // two bars, 2 s
    assert.deepEqual(t(60, [1, 3]), [[1, 1], [3, 3]]); // one bar, 4 s
});

test('notes ringing over the bar line keep it down', () => {
    const ring = { isLetRing: true };
    const at = (bar1, bar2) => where(fit(scoreOf([track([[HIGH], [LOW, bar1], [bar2], [HIGH], [HIGH]])], 60), -5)).map(([a, b]) => [a, b]);
    assert.deepEqual(at([4, 2, ring], [5, 2, ring]), [[1, 2]]);
    assert.deepEqual(at([4, 2, ring], [5, 2]), [[1, 1]]); // the ringing stops there
    assert.deepEqual(at([4, 2, ring], [4, 4, ring]), [[1, 1]]); // the string is played again
});

test('only the tracks shown count, and the others stay as written', () => {
    const mine = track(bars(6, [1])), other = track(bars(6, [4]));
    const score = scoreOf([mine, other]);
    assert.deepEqual(where(fit(score, -5, [0])), [[1, 1, -5]]);
    assert.deepEqual(other.staves[0].stringTuning.tunings, B7);
    assert.deepEqual(where(fit(score, -5)), [[1, 1, -5], [4, 4, -5]]);
});

test('a fit is the same only when what its method uses is', () => {
    const shift = { tuningName: 'E Standard', method: 'shift', capo: 'auto' };
    assert.ok(sameFit(shift, { ...shift, capo: 3, sections: true }));
    assert.ok(!sameFit(shift, { ...shift, pedal: -5 }));
    assert.ok(!sameFit({ ...shift, method: 'sound' }, { ...shift, method: 'sound', sections: true }));
    assert.ok(sameFit(null, null) && !sameFit(shift, null));
    assert.deepEqual([pedalOf({ ...shift, pedal: 5 }), pedalOf({ ...shift, method: 'capo', pedal: -5 }), pedalOf(null)], [0, 0, 0]);
});
