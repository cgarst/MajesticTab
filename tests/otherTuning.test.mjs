import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { KNOWN_TUNINGS, parseTypedTuning, findTuning, tuningsForMode, tuningChoices, tuningNotes, rememberOtherTuning, getDefaultTuning, setDefaultTuning } = await import('../src/utils/tuningUtils.js');
const { getGuitarChoice, setGuitarChoice, applyScoreAdaptation } = await import('../src/utils/tabAdapter.js');
beforeEach(() => store.clear());

const lowToHigh = (text, mode = 'guitar') => findTuning(parseTypedTuning(text, mode))?.midi.slice().reverse();

test('typing the notes of a known tuning gives that tuning', () => {
    for (const mode of ['guitar', 'bass']) {
        for (const t of tuningsForMode(mode)) assert.equal(parseTypedTuning(tuningNotes(t.midi), mode), t.shortName);
    }
    assert.equal(parseTypedTuning('dadfae', 'guitar'), 'DADFAE');
    assert.deepEqual(lowToHigh('DADFAD'), [38, 45, 50, 53, 57, 62]);
});

test('octaves are worked out from standard tuning', () => {
    assert.deepEqual(lowToHigh('C G C G C E'), [36, 43, 48, 55, 60, 64]);
    assert.deepEqual(lowToHigh('C G D A E G'), [36, 43, 50, 57, 64, 67]);
    assert.deepEqual(lowToHigh('F C F A# D G'), [29, 36, 41, 46, 50, 55]);
    assert.deepEqual(lowToHigh('A D G C F A D'), [33, 38, 43, 48, 53, 57, 62]);
    assert.deepEqual(lowToHigh('E A E A D G B E'), [28, 33, 40, 45, 50, 55, 59, 64]);
    assert.deepEqual(lowToHigh('C G D A', 'bass'), [24, 31, 38, 45]);
    assert.deepEqual(lowToHigh('Cb E A D G B'), [35, 40, 45, 50, 55, 59]);
});

test('typed octaves are used as they are, on every note or none', () => {
    assert.deepEqual(lowToHigh('E3 A3 D4 G4 B3 E4'), [52, 57, 62, 67, 59, 64]);
    assert.equal(parseTypedTuning('E2 A2 D3 G3 B3 E4', 'guitar'), 'E Standard');
    assert.equal(parseTypedTuning('E2 A D G B E', 'guitar'), null);
});

test('what is not a tuning of a guitar or bass is refused', () => {
    for (const text of ['', 'D A D', 'D A D X B E', 'E A D G', 'C# F# B E A D G B E']) assert.equal(parseTypedTuning(text, 'guitar'), null);
    assert.equal(parseTypedTuning('E A D', 'bass'), null);
    for (const id of [null, '', 'midi:', 'midi:64,59', 'midi:900,1,2,3', 'midi:64,59,<b>']) assert.equal(findTuning(id), null);
});

test('a typed tuning is a default, a choice for a song and a fit, and stays in the list', () => {
    const id = parseTypedTuning('C G C G C E', 'guitar');
    setDefaultTuning(id, 'guitar');
    assert.equal(getDefaultTuning('guitar'), id);
    const song = { name: 'song.gp5', size: 1 };
    assert.equal(getGuitarChoice(song, 'guitar').pref.tuningName, id);

    setDefaultTuning('native', 'guitar');
    const staff = { capo: 0, stringTuning: { tunings: [64, 59, 55, 50, 45, 40], name: '', finish() {} }, bars: [{ voices: [{ beats: [{ playbackStart: 0, notes: [{ string: 1, fret: 3, isStringed: true }] }] }] }] };
    const score = { tracks: [{ name: 'Guitar', staves: [staff], playbackInfo: { program: 29 } }] };
    const pref = { enabled: true, tuningName: id, method: 'shift', capo: 'auto' };
    setGuitarChoice(song, { pref, count: 'native' }, score, 'guitar');
    assert.deepEqual(getGuitarChoice(song, 'guitar').pref, pref);
    applyScoreAdaptation(score, pref, 'guitar');
    const [note] = staff.bars[0].voices[0].beats[0].notes;
    assert.equal(findTuning(id).midi.at(-note.string) + note.fret, 43);
    assert.equal(staff.stringTuning.name, 'C G C G C E');

    assert.equal(tuningChoices('guitar', id, id).filter((t) => t.id).length, 1);
    rememberOtherTuning(id, 'guitar');
    assert.equal(tuningChoices('guitar', 'native', false).at(-1).name, 'C G C G C E');
    assert.equal(tuningChoices('bass').some((t) => t.id), false);
    assert.equal(KNOWN_TUNINGS.some((t) => t.id), false);
});
