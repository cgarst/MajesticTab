import test from 'node:test';
import assert from 'node:assert/strict';
import { applyScoreAdaptation, getSongGuitar, sameFit, usesCapo, usesPedal } from '../src/utils/tabAdapter.js';

const E = [64, 59, 55, 50, 45, 40];
const DROP_D = [64, 59, 55, 50, 45, 38];

/** Fits a one-bar tab, its notes as [string from the lowest, fret], to a guitar with "Shift Frets". */
function fit(tuningName, notes, { tab = E, capo = 0, ...pref } = {}) {
    const list = notes.map(([string, fret]) => ({ string, fret, isStringed: true }));
    const staff = {
        capo,
        stringTuning: { tunings: [...tab], name: '', finish() {} },
        bars: [{ voices: [{ beats: list.map((n, i) => ({ playbackStart: i * 960, notes: [n] })) }] }]
    };
    const score = { tracks: [{ name: 'Guitar', staves: [staff], tuning: [...tab], playbackInfo: { program: 25 } }] };
    const summary = applyScoreAdaptation(score, { enabled: true, tuningName, method: 'shift', capo: 'auto', ...pref }, 'guitar');
    return { summary, staff, frets: list.map((n) => [n.string, n.fret]) };
}
const SCALE = [[1, 0], [1, 3], [2, 0], [2, 2], [3, 0], [4, 0], [5, 1], [6, 0]];

test('it says which fret a capo helps on, and using it gives the tab as written', () => {
    assert.deepEqual(fit('D Standard', SCALE).summary.capoFor, { fret: 2, all: true, fits: false });
    const { summary, staff, frets } = fit('D Standard', SCALE, { useCapo: true });
    assert.equal(summary.capo, 2);
    assert.equal(staff.capo, 2);
    assert.deepEqual(frets, SCALE);
});

test('no capo is needed for a tab that fits, and none helps one that is lower', () => {
    assert.deepEqual(fit('E Standard', SCALE).summary.capoFor, { fret: 0, all: false, fits: true });
    assert.deepEqual(fit('Eb Standard', SCALE, { tab: E.map((n) => n - 2) }).summary.capoFor, { fret: 0, all: false, fits: false });
});

test('a capo that covers low notes the guitar has does not help', () => {
    const tab = DROP_D;
    assert.equal(fit('D Standard', [[2, 0], [3, 0], [4, 0]], { tab }).summary.capoFor.fret, 2);
    assert.equal(fit('D Standard', [[1, 0], [2, 0], [3, 0], [4, 0]], { tab }).summary.capoFor.fret, 0);
});

test('a tab written with a capo asks for that capo', () => {
    assert.deepEqual(fit('E Standard', SCALE, { capo: 2 }).summary.capoFor, { fret: 2, all: true, fits: false });
    assert.deepEqual(fit('E Standard', SCALE, { capo: 2, useCapo: true }).frets, SCALE);
    assert.deepEqual(fit('E Standard', SCALE, { capo: 7, useCapo: true }).frets, SCALE);
});

test('a chosen fret is used whether it helps or not', () => {
    assert.equal(fit('E Standard', [[3, 5], [4, 5]], { useCapo: true, capo: 3 }).summary.capo, 3);
});

test('a song saved with the old Capo method opens with the option on', () => {
    const saved = JSON.stringify({ enabled: true, tuningName: 'D Standard', method: 'capo', capo: 3, pedal: true });
    globalThis.localStorage = { getItem: () => saved, setItem() {}, removeItem() {} };
    const pref = getSongGuitar({ name: 'song.gp5', size: 1 });
    assert.deepEqual(pref, { enabled: true, tuningName: 'D Standard', method: 'shift', useCapo: true, capo: 3 });
    delete globalThis.localStorage;
});

test('a capo takes the place of a pedal, and its fret counts only when it is used', () => {
    const shift = { tuningName: 'E Standard', method: 'shift', capo: 'auto' };
    assert.deepEqual([usesCapo({ ...shift, useCapo: true }), usesPedal({ ...shift, useCapo: true, pedal: true })], [true, false]);
    assert.ok(!sameFit(shift, { ...shift, useCapo: true }));
    assert.ok(!sameFit({ ...shift, useCapo: true }, { ...shift, useCapo: true, capo: 3 }));
    assert.equal(usesCapo({ ...shift, method: 'transpose', useCapo: true }), false);
});
