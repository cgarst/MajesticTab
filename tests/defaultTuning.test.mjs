import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { applyScoreAdaptation, findAdaptTuning, getGuitarChoice, resolveChoice, setGuitarChoice, isDefaultChoice } = await import('../src/utils/tabAdapter.js');
const { getDefaultTuning, setDefaultTuning, getDefaultGpStringCount } = await import('../src/utils/tuningUtils.js');
beforeEach(() => store.clear());

const midi = (name) => findAdaptTuning(name).midi;
const AS_WRITTEN = { pref: null, count: 'native' };
const SEVEN = { pref: null, count: '7' };
const plain = (tuningName) => ({ enabled: true, tuningName, method: 'shift', capo: 'auto' });
const file = () => ({ name: 'song.gp5', size: 1 });

/** A score with one guitar per tuning, each playing `beats`: lists of [string from the lowest, fret]. */
function scoreOf(tunings, beats = [[[1, 0]]], capo = 0) {
    return { tracks: tunings.map((tab) => {
        const notes = beats.map((beat) => beat.map(([string, fret]) => ({ string, fret, isStringed: true })));
        const staff = { capo, stringTuning: { tunings: [...tab], name: '', finish() {} }, bars: [{ voices: [{ beats: notes.map((n, i) => ({ playbackStart: i * 480, notes: [...n] })) }] }] };
        return { name: 'Guitar', staves: [staff], tuning: [...tab], playbackInfo: { program: 29 }, notes };
    }) };
}

test('a guitar that has every string the tab plays keeps every fret', () => {
    let seed = 7;
    const random = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return Math.floor(seed / 65536) % n; };
    const beats = Array.from({ length: 400 }, () => {
        const strings = [1, 2, 3, 4, 5, 6].filter(() => random(3) === 0);
        return (strings.length ? strings : [1 + random(6)]).map((s) => [s, random(4) ? random(20) : 0]);
    });
    for (const [from, to, extra] of [['E Standard', 'E Standard', 0], ['E Standard', '7-String Standard', 1], ['E Standard', '8-String Standard', 2], ['Eb Standard', '7-String Eb', 1], ['D Standard', '7-String Drop G', 1]]) {
        const score = scoreOf([midi(from)], beats);
        const summary = applyScoreAdaptation(score, plain(to), 'guitar');
        const { notes, staves } = score.tracks[0];
        assert.deepEqual(notes.map((beat) => beat.map((n) => [n.string - extra, n.fret])), beats, `${from} on ${to}`);
        assert.deepEqual([summary.unplayable, summary.dropped], [0, 0]);
        assert.deepEqual(staves[0].stringTuning.tunings, midi(to));
    }
});

test('a tuning that differs only on a string the tab never plays keeps the frets too', () => {
    const beats = [[[2, 3]], [[3, 2], [4, 0]], [[6, 12]]];
    const score = scoreOf([midi('Drop D')], beats);
    applyScoreAdaptation(score, plain('7-String Standard'), 'guitar');
    assert.deepEqual(score.tracks[0].notes.map((beat) => beat.map((n) => [n.string - 1, n.fret])), beats);
});

test('added strings are the named tuning where they make one, and have a place of their own where not', () => {
    const seven = (...tunings) => resolveChoice(scoreOf(tunings), SEVEN, 'guitar');
    assert.deepEqual(seven(midi('E Standard')), { pref: plain('7-String Standard'), count: 'native' });
    assert.deepEqual(seven(midi('E Standard'), midi('7-String Standard')), { pref: plain('7-String Standard'), count: 'native' });
    assert.deepEqual(seven(midi('D Standard')), { ...SEVEN, notes: 'A D G C F A D' });
    assert.deepEqual(seven(midi('E Standard'), midi('D Standard')), { ...SEVEN, notes: '' });
    assert.deepEqual(seven(midi('8-String Standard')), AS_WRITTEN);
    // A song with a 7-string part is 7 strings as written, whatever its other parts have
    assert.deepEqual(seven(midi('7-String Standard'), midi('D Standard')), AS_WRITTEN);
    assert.deepEqual(resolveChoice(scoreOf([midi('7-String Standard'), midi('D Standard')]), { pref: null, count: '8' }, 'guitar').count, '8');
    assert.deepEqual(resolveChoice(scoreOf([midi('E Standard')], undefined, 2), SEVEN, 'guitar').count, '7'); // keeps the tab's capo
    const bass = { ...scoreOf([midi('Bass Standard')]) };
    bass.tracks[0].playbackInfo.program = 33;
    assert.equal(resolveChoice(bass, { pref: null, count: '5' }, 'bass').pref.tuningName, '5-String Bass');
});

test('a choice that comes to the same as Settings is not saved with the song', () => {
    setDefaultTuning('7', 'guitar');
    const score = scoreOf([midi('E Standard')]);
    const song = file();
    setGuitarChoice(song, { pref: plain('7-String Standard'), count: 'native' }, score, 'guitar');
    assert.deepEqual([...store.keys()], ['gpDefaultStringsGuitar']);
    setGuitarChoice(song, AS_WRITTEN, score, 'guitar');
    assert.deepEqual(getGuitarChoice(song, 'guitar'), AS_WRITTEN);
    assert.ok(!isDefaultChoice(getGuitarChoice(song, 'guitar'), score, 'guitar'));
    setGuitarChoice(song, SEVEN, score, 'guitar');
    assert.deepEqual(getGuitarChoice(song, 'guitar'), SEVEN);
    assert.equal(store.size, 1);
});

test('a default tuning fits new songs, and a song can still be as written', () => {
    setDefaultTuning('Drop D', 'guitar');
    const score = scoreOf([midi('E Standard')]);
    const song = file();
    assert.deepEqual(getGuitarChoice(song, 'guitar').pref, plain('Drop D'));
    assert.equal(getGuitarChoice(song, 'bass').pref, null);
    assert.equal(getDefaultGpStringCount('guitar'), 'native');
    for (const choice of [AS_WRITTEN, SEVEN]) {
        setGuitarChoice(song, choice, score, 'guitar');
        assert.deepEqual(getGuitarChoice(song, 'guitar'), choice);
    }
});

test('settings and songs saved before read as they did', () => {
    store.set('gpDefaultStringsGuitar', '8');
    store.set('gpDefaultStringsBass', '5');
    assert.deepEqual([getDefaultTuning('guitar'), getDefaultTuning('bass')], ['8', '5']);
    store.set('gpDefaultStringsGuitar', 'nonsense');
    assert.equal(getDefaultTuning('guitar'), 'native');
    store.delete('gpDefaultStringsGuitar');
    store.set('majestictab_usual_guitar', JSON.stringify({ enabled: true, tuningName: 'Drop C' }));
    assert.equal(getDefaultTuning('guitar'), 'Drop C');
});
