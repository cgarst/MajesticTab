import test from 'node:test';
import assert from 'node:assert/strict';
import { planFingering } from '../src/utils/fingeringPlanner.js';
import { applyScoreAdaptation, restoreScoreAdaptation } from '../src/utils/tabAdapter.js';

const STD = [64, 59, 55, 50, 45, 40]; // highest string first
const EB = [63, 58, 54, 49, 44, 39];

// helper: a unit from [stringIndexOnTab, fret] pairs written for E standard, mapped straight across (k = 0)
const unitOf = (pairs, extra = {}) => ({
    notes: pairs.map(([i, fret], q) => ({ pitch: STD[i] + fret, staticJ: i, srcFretted: fret > 0, ...(extra[q] || {}) }))
});
const span = (placed) => {
    const f = placed.filter(x => x.fret > 0).map(x => x.fret);
    return f.length ? Math.max(...f) - Math.min(...f) : 0;
};

test('notes that already fit stay on their string', () => {
    const units = [unitOf([[0, 3], [5, 0]]), unitOf([[1, 2]]), unitOf([[2, 0], [4, 2]])];
    const { units: out, folded } = planFingering({ units, player: STD });
    assert.equal(folded, 0);
    out.forEach((placed, ui) => placed.forEach((p, q) => {
        assert.equal(p.j, units[ui].notes[q].staticJ);
        assert.equal(p.fret, units[ui].notes[q].pitch - STD[p.j]);
    }));
});

test('an open string inside a high-position chord does not stretch the hand when the guitar is tuned down', () => {
    // E standard tab: fret 5 on the high E with the open D below it. A half step down, the open D becomes fret 1,
    // which would stretch a hand sitting at fret 6 over five frets.
    const units = [unitOf([[0, 5], [3, 0]])];
    const { units: out } = planFingering({ units, player: EB });
    assert.ok(span(out[0]) <= 3, `span was ${span(out[0])}`);
    out[0].forEach((p, q) => assert.equal(EB[p.j] + p.fret, units[0].notes[q].pitch)); // pitch kept, no fold
});

test('a displaced note stays near the hand instead of jumping to the nut or a far position', () => {
    // A phrase around fret 7 with one open string. Capo 2 removes the open G, so it needs a fretted G3 elsewhere.
    const phrase = [
        unitOf([[1, 7]]), unitOf([[2, 7]]), unitOf([[2, 0], [0, 7]]), unitOf([[1, 8]]), unitOf([[2, 7]])
    ];
    const { units: out } = planFingering({ units: phrase, player: STD, capo: 2 });
    const pos = out.map(placed => { const f = placed.filter(x => x.fret > 0).map(x => x.fret); return f.length ? Math.min(...f) : null; })
        .filter(x => x !== null);
    for (let i = 1; i < pos.length; i++) assert.ok(Math.abs(pos[i] - pos[i - 1]) <= 4, `hand jumped ${pos[i - 1]} -> ${pos[i]}`);
});

test('open strings carry the hand position through instead of resetting it', () => {
    const units = [unitOf([[1, 7]]), unitOf([[5, 0]]), unitOf([[1, 8]])];
    const { units: out } = planFingering({ units, player: STD });
    assert.equal(out[1][0].fret, 0);
    assert.equal(out[0][0].j, 1);
    assert.equal(out[2][0].j, 1);
});

test('a chord that cannot be fingered folds an inner voice before the bass', () => {
    // G2 B2 D3 G3 with a capo at 2: the four notes need more strings than are low enough
    const units = [{ notes: [[55 - 12, 0], [47, 0], [50, 0], [55, 0]].map(([pitch], q) => ({ pitch, staticJ: 5 - q, srcFretted: false })) }];
    const { units: out, folded } = planFingering({ units, player: STD, capo: 2 });
    assert.ok(folded >= 1);
    const bass = out[0][0];
    assert.equal(bass.shift, 0, 'the bass note must not be folded');
    assert.equal(new Set(out[0].map(p => p.j)).size, 4, 'every note on its own string');
});

test('a tied note stays on the string of the note it continues', () => {
    const units = [unitOf([[1, 7]], [{ id: 'a' }]), unitOf([[0, 5], [1, 7]], { 1: { id: 'b', linkId: 'a' } })];
    const { units: out } = planFingering({ units, player: EB });
    assert.equal(out[1][1].j, out[0][0].j);
    assert.equal(out[1][1].fret, out[0][0].fret);
});

test('pinned notes (harmonics) keep their string and fret, and other notes avoid that string', () => {
    const units = [{ notes: [
        { pitch: 64 + 12, staticJ: 0, srcFretted: true, fixed: { j: 0, fret: 12 } },
        { pitch: 64, staticJ: 0, srcFretted: false }
    ] }];
    const { units: out } = planFingering({ units, player: STD });
    assert.deepEqual([out[0][0].j, out[0][0].fret], [0, 12]);
    assert.notEqual(out[0][1].j, 0);
});

test('a note no string can reach is parked and counted, not dropped', () => {
    const units = [{ notes: [{ pitch: 10, staticJ: 0, srcFretted: false }] }];
    const { units: out, folded } = planFingering({ units, player: STD });
    assert.equal(out[0].length, 1);
    assert.equal(folded, 1);
});

test('empty input and empty units are fine', () => {
    assert.deepEqual(planFingering({ units: [], player: STD }).units, []);
    assert.equal(planFingering({ units: [{ notes: [] }], player: STD }).units[0].length, 0);
});

// ---- through the real adapter, with a minimal score
function mockScore(bars) {
    const staff = {
        bars: bars.map(beats => ({ voices: [{ beats: beats.map((notes, i) => ({ playbackStart: i * 960, notes: notes.map(([i2, fret]) => ({ string: 6 - i2, fret, isStringed: true })) })) }] })),
        capo: 0,
        stringTuning: { tunings: [...STD], name: 'E Standard', finish() {} }
    };
    return { tracks: [{ name: 'Guitar', staves: [staff], tuning: [...STD], playbackInfo: {} }] };
}

test('applyScoreAdaptation keeps every sounding pitch, stays inside the fret range, and restores cleanly', () => {
    const bars = [
        [[[0, 5], [3, 0]], [[1, 7]], [[2, 7], [5, 0]], [[0, 3]]],
        [[[1, 8]], [[0, 5], [4, 0]], [[3, 0]], [[2, 9], [5, 3]]]
    ];
    const score = mockScore(bars);
    const original = bars.flat().map(b => b.map(([i, f]) => STD[i] + f));
    for (const [name, method] of [['Eb Standard', 'shift'], ['D Standard', 'shift'], ['Drop D', 'shift'], ['E Standard', 'capo']]) {
        const sum = applyScoreAdaptation(score, { enabled: true, tuningName: name, method: 'shift', useCapo: method === 'capo', capo: 2 }, 'guitar');
        assert.ok(sum, name);
        const staff = score.tracks[0].staves[0];
        const tun = staff.stringTuning.tunings;
        const sounded = staff.bars.flatMap(b => b.voices[0].beats).map(b => b.notes.map(n => tun[tun.length - n.string] + staff.capo + n.fret));
        sounded.forEach((chord, bi) => chord.forEach((pitch, q) => {
            if (sum.unplayable === 0) assert.equal(pitch, original[bi][q], `${name} beat ${bi}`);
        }));
        for (const b of staff.bars.flatMap(b => b.voices[0].beats)) for (const n of b.notes) assert.ok(n.fret >= 0 && n.fret + staff.capo <= 24);
    }
    restoreScoreAdaptation(score, 'guitar');
    const back = score.tracks[0].staves[0].bars.flatMap(b => b.voices[0].beats).map(b => b.notes.map(n => STD[6 - n.string] + n.fret));
    assert.deepEqual(back, original);
});

const TAB7 = [64, 59, 55, 50, 45, 40, 35];

test('7-string chord drops an out-of-range low note when its octave is already in the chord', () => {
    // 7-string B5 chord: F#3 (D4), B2 (A2), F#2 (E2), B1 (open B) -> drop B1, keep the 3-note shape
    const chord = {
        notes: [[3, 4], [4, 2], [5, 2], [6, 0]].map(([i, fret]) => ({
            pitch: TAB7[i] + fret, staticJ: i, srcFretted: fret > 0
        }))
    };
    const { units: out, folded } = planFingering({ units: [chord], player: STD });
    assert.equal(folded, 0);
    assert.deepEqual(out[0].slice(0, 3).map(p => [p.j, p.fret]), [[3, 4], [4, 2], [5, 2]]);
    assert.equal(out[0][3].dropped, true);
});

test('playable fretted lead phrase stays on its written strings instead of jumping to an open string', () => {
    const phrase = [
        [2, 8], [2, 6], [2, 14], [2, 13], [2, 12], [2, 11], [3, 15], [3, 14]
    ].map(([i, fret]) => ({
        notes: [{ pitch: TAB7[i] + fret, staticJ: i, srcFretted: true }]
    }));
    const { units: out } = planFingering({ units: phrase, player: STD });
    out.forEach((placed, ui) => {
        assert.equal(placed[0].j, phrase[ui].notes[0].staticJ, `unit ${ui} moved string`);
        assert.equal(placed[0].fret, phrase[ui].notes[0].pitch - STD[placed[0].j]);
    });
});

test('single-note riff avoids skipping strings to hit an open string when an adjacent fretted note fits', () => {
    // 7th-string riff B1-D2-B1-E2-E2-D2-B1 adapted to 6-string standard: should not bounce E7 -> open D -> E7
    const riff = [0, 3, 0, 5, 5, 3, 0].map(fret => ({
        notes: [{ pitch: TAB7[6] + fret, staticJ: 6, srcFretted: fret > 0 }]
    }));
    const { units: out } = planFingering({ units: riff, player: STD });
    for (let i = 1; i < out.length; i++) {
        assert.ok(Math.abs(out[i][0].j - out[i - 1][0].j) <= 1,
            `string skip between ${i - 1} (j=${out[i - 1][0].j}) and ${i} (j=${out[i][0].j})`);
    }
});

test('applyScoreAdaptation drops redundant low bass notes and restoreScoreAdaptation puts them back', () => {
    const staff = {
        bars: [{
            voices: [{
                beats: [{
                    playbackStart: 0,
                    notes: [[3, 4], [4, 2], [5, 2], [6, 0]].map(([i, fret]) => ({ string: 7 - i, fret, isStringed: true }))
                }]
            }]
        }],
        capo: 0,
        stringTuning: { tunings: [...TAB7], name: '7-String Standard', finish() {} }
    };
    const score = { tracks: [{ name: 'JP 1', staves: [staff], tuning: [...TAB7], playbackInfo: {} }] };
    const sum = applyScoreAdaptation(score, { enabled: true, tuningName: 'E Standard', method: 'shift', capo: 'auto' }, 'guitar');
    assert.ok(sum);
    assert.equal(staff.bars[0].voices[0].beats[0].notes.length, 3);
    assert.deepEqual(
        staff.bars[0].voices[0].beats[0].notes.map(n => [6 - n.string, n.fret]),
        [[3, 4], [4, 2], [5, 2]]
    );
    restoreScoreAdaptation(score, 'guitar');
    assert.equal(staff.bars[0].voices[0].beats[0].notes.length, 4);
    assert.deepEqual(
        staff.bars[0].voices[0].beats[0].notes.map(n => [7 - n.string, n.fret]),
        [[3, 4], [4, 2], [5, 2], [6, 0]]
    );
});

test('applyScoreAdaptation detaches slide and tie links pointing to dropped notes and restores them', () => {
    const notes0 = [[4, 2], [5, 2], [6, 0]].map(([i, fret]) => ({ string: 7 - i, fret, isStringed: true }));
    const nextNote = { string: 7 - 5, fret: 4, isStringed: true, slideOrigin: notes0[2], slideInType: 1, tieOrigin: notes0[2], isTieDestination: true };
    notes0[2].slideTarget = nextNote;
    notes0[2].slideOutType = 1;
    notes0[2].tieDestination = nextNote;
    const staff = {
        bars: [{
            voices: [{
                beats: [
                    { playbackStart: 0, notes: notes0 },
                    { playbackStart: 960, notes: [nextNote] }
                ]
            }]
        }],
        capo: 0,
        stringTuning: { tunings: [...TAB7], name: '7-String Standard', finish() {} }
    };
    const score = { tracks: [{ name: 'JP 1', staves: [staff], tuning: [...TAB7], playbackInfo: {} }] };
    applyScoreAdaptation(score, { enabled: true, tuningName: 'E Standard', method: 'shift', capo: 'auto' }, 'guitar');
    assert.equal(staff.bars[0].voices[0].beats[0].notes.length, 2);
    assert.equal(nextNote.slideOrigin, null);
    assert.equal(nextNote.slideInType, 0);
    assert.equal(nextNote.tieOrigin, null);
    assert.equal(nextNote.isTieDestination, false);

    restoreScoreAdaptation(score, 'guitar');
    assert.equal(staff.bars[0].voices[0].beats[0].notes.length, 3);
    assert.equal(nextNote.slideOrigin, notes0[2]);
    assert.equal(nextNote.slideInType, 1);
    assert.equal(nextNote.tieOrigin, notes0[2]);
    assert.equal(nextNote.isTieDestination, true);
});

test('a chord that would only fit far up the neck is played lower, without its upper notes', () => {
    // An open-string voicing written at frets 9 to 11, on a guitar sounding seven semitones low
    const low7 = [57, 52, 48, 43, 38, 33, 28];
    const notes = [[54, 9], [61, 11], [66, 11], [59, 0], [64, 0]].map(([pitch, srcFret], i) => ({ pitch, srcFret, srcFretted: srcFret > 0, staticJ: 4 - i }));
    const [placed] = planFingering({ units: [{ notes }], player: low7 }).units;
    const frets = placed.filter((p) => !p.dropped && p.fret > 0).map((p) => p.fret);
    assert.ok(Math.max(...frets) <= 15 && Math.max(...frets) - Math.min(...frets) <= 5, String(frets));
    assert.equal(placed[0].dropped, false);
    assert.equal(low7[placed[0].j] + placed[0].fret, 54); // the bass keeps its pitch
});

test('a power chord moved to a lower-sounding guitar stays on neighbouring strings', () => {
    // B1 F#2 B2, written on the three lowest strings it has, after a palm-muted root
    const low7 = [57, 52, 48, 43, 38, 33, 28];
    const root = { notes: [{ pitch: 35, srcFret: 0, srcFretted: false, staticJ: 6 }] };
    const chord = { notes: [[35, 0, 6], [42, 2, 5], [47, 2, 4]].map(([pitch, srcFret, staticJ]) => ({ pitch, srcFret, srcFretted: srcFret > 0, staticJ })) };
    const { units } = planFingering({ units: [root, chord, root, chord], player: low7 });
    for (const placed of [units[1], units[3]]) {
        const strings = placed.map((p) => p.j).sort();
        assert.equal(strings[2] - strings[0], 2, JSON.stringify(placed));
        assert.equal(placed[0].j, units[0][0].j, 'the muted root stays under the same finger');
    }
});

test('the hand stays where the tab had it, on a higher string, when the transposed string would take it up the neck', () => {
    // Written 5 and 7 on one string, then fret 2 below: seven semitones down, the same string would mean 7 and 9
    const low7 = [57, 52, 48, 43, 38, 33, 28];
    const note = (pitch, srcFret, staticJ) => ({ notes: [{ pitch, srcFret, srcFretted: true, staticJ }] });
    const chug = () => note(30, 2, 6);
    const { units } = planFingering({ units: [note(40, 5, 5), note(42, 7, 5), chug(), chug(), chug()], player: low7 });
    assert.deepEqual(units.map((u) => [u[0].j, u[0].fret]), [[4, 2], [4, 4], [6, 2], [6, 2], [6, 2]]);
});

// ---- a 7-string tab on a 6-string in B standard: the same strings without the high E, and F# for G
const B_STD = [59, 54, 50, 45, 40, 35];

/** Fits beats of [tab string from the top, fret] pairs to B standard; gives [string from the top, fret] or null per note. */
function fitToB(beats, method = 'shift') {
    const notes = beats.map((pairs) => pairs.map(([i, fret]) => ({ string: 7 - i, fret, isStringed: true })));
    const staff = {
        bars: [{ voices: [{ beats: notes.map((list, i) => ({ playbackStart: i * 960, notes: [...list] })) }] }],
        capo: 0,
        stringTuning: { tunings: [...TAB7], name: '7-String Standard', finish() {} }
    };
    const score = { tracks: [{ name: 'Acoustic', staves: [staff], tuning: [...TAB7], playbackInfo: {} }] };
    const summary = applyScoreAdaptation(score, { enabled: true, tuningName: 'B Standard', method: 'shift', useCapo: method === 'capo', capo: 'auto' }, 'guitar');
    const beatsNow = staff.bars[0].voices[0].beats;
    return { summary, placed: notes.map((list, b) => list.map((n) => (beatsNow[b].notes.includes(n) ? [6 - n.string, n.fret] : null))) };
}

test('a part that is mostly on the high E still keeps the strings the guitar shares, and their open notes', () => {
    const melody = Array.from({ length: 12 }, (_, i) => [[0, i % 3]]);
    const riff = [[[5, 0]], [[4, 2], [5, 0]], [[3, 2], [5, 0]], [[3, 0], [5, 0]], [[4, 0]], [[6, 0]]];
    const { placed } = fitToB([...melody, ...riff]);
    assert.deepEqual(placed.slice(melody.length), riff.map((beat) => beat.map(([i, fret]) => [i - 1, fret])));
});

test('auto capo still makes up for a guitar tuned a fourth low', () => {
    const { summary } = fitToB([[[0, 0]], [[0, 2]], [[0, 3]], [[1, 0]], [[2, 0]]], 'capo');
    assert.equal(summary.capo, 5);
});

test('an open note stays open when the guitar has that string, even with the hand up the neck', () => {
    const note = (pitch, srcFret, staticJ) => ({ notes: [{ pitch, srcFret, srcFretted: srcFret > 0, staticJ }] });
    // The open A is given the E string as its own, where it would be fret 5, next to the hand
    const { units } = planFingering({ units: [note(50, 5, 3), note(45, 0, 4), note(50, 5, 3)], player: B_STD });
    assert.deepEqual([units[1][0].j, units[1][0].fret], [3, 0]);
});

test('one of two notes at the same pitch goes when that keeps the chord in an easy shape', () => {
    // E4 B3 B3 F#3 B2, the B written both open and fretted
    const { placed: [chord], summary } = fitToB([[[0, 0], [1, 0], [2, 4], [3, 4], [4, 2]]]);
    assert.equal(summary.unplayable, 0);
    assert.deepEqual([chord[0], chord[3], chord[4]], [[0, 5], [2, 4], [3, 2]]);
    assert.deepEqual([chord[1], chord[2]].filter(Boolean), [[1, 5]]);
});

test('two notes at the same pitch both stay when they already lie well', () => {
    const { units: [placed] } = planFingering({ units: [unitOf([[0, 0], [1, 5]])], player: STD });
    assert.deepEqual(placed.map((p) => [p.j, p.fret]), [[0, 0], [1, 5]]);
});

test('a chord with more notes than strings loses the spare ones, never the bass, and no two share a string', () => {
    const { placed: [chord], summary } = fitToB([[[0, 2], [1, 2], [2, 4], [3, 4], [4, 2], [5, 2], [6, 0]]]);
    const kept = chord.filter(Boolean);
    assert.equal(summary.unplayable, 0);
    assert.ok(kept.length >= 5 && kept.length <= 6, String(kept.length));
    assert.equal(new Set(kept.map(([j]) => j)).size, kept.length);
    assert.deepEqual(chord[6], [5, 0]);
});

const stretch = (chord) => { const f = chord.filter((x) => x && x[1] > 0).map((x) => x[1]); return Math.max(...f) - Math.min(...f); };

test('a big chord built on open strings the guitar lacks gives up an inner note, and keeps its bass and top', () => {
    // A2 A3 G3 A4 E4, open strings between two fretted ones
    const { placed: [chord], summary } = fitToB([[[4, 0], [3, 7], [2, 0], [1, 10], [0, 0]]]);
    assert.equal(summary.unplayable, 0);
    assert.deepEqual(chord, [[3, 0], [2, 7], null, [0, 10], [1, 10]]);
});

test('a chord that keeps its written shape loses no notes, however far up it moves', () => {
    const shape = [[5, 9], [4, 9], [3, 9], [2, 9], [1, 9], [0, 8]];
    const { placed: [chord], summary } = fitToB([shape]);
    assert.equal(summary.dropped, 0);
    assert.deepEqual(chord, shape.map(([i, fret]) => [i, fret + 5]));
});

test('a strummed chord is never left with a stretch of five frets', () => {
    for (const shape of [[[4, 0], [3, 3], [2, 0], [1, 6], [0, 0]], [[4, 0], [3, 3], [2, 5], [1, 3], [0, 5]]]) {
        const { placed: [chord], summary } = fitToB([shape]);
        assert.equal(summary.unplayable, 0);
        assert.ok(stretch(chord) <= 4, JSON.stringify(chord));
    }
});

test('two high notes that only fit far up the neck keep their octave', () => {
    const { placed: [pair], summary } = fitToB([[[1, 12], [0, 12]]]);
    assert.equal(summary.unplayable, 0);
    assert.deepEqual(pair, [[1, 17], [0, 17]]);
});

test('a note written to ring is not cut short by the next one when another string is as handy', () => {
    const notes = (rings) => [
        { notes: [{ pitch: 57, srcFret: 7, srcFretted: true, staticJ: 2, srcJ: 2, rings }] },
        { notes: [{ pitch: 60, srcFret: 10, srcFretted: true, staticJ: 2, srcJ: 1, rings }] }
    ];
    const strings = (rings) => planFingering({ units: notes(rings), player: B_STD }).units.map(([p]) => p.j);
    assert.equal(new Set(strings(false)).size, 1);
    assert.equal(new Set(strings(true)).size, 2);
});

test('a big chord goes for the easy shape low on the neck, muting a string rather than climbing for every inner note', () => {
    // A2 F3 G3 F4 E4: all five notes only fit at frets 10 to 14
    const { placed: [chord], summary } = fitToB([[[4, 0], [3, 3], [2, 0], [1, 6], [0, 0]]]);
    assert.equal(summary.unplayable, 0);
    assert.deepEqual(chord, [[3, 0], [2, 3], null, [0, 6], null]);
});

test('a big chord leaves out an inner note rather than skip a string the tab did not skip', () => {
    // A2 F3 C4 D4 A4
    const { placed: [chord] } = fitToB([[[4, 0], [3, 3], [2, 5], [1, 3], [0, 5]]]);
    assert.deepEqual(chord, [[3, 0], null, [2, 10], [1, 8], [0, 10]]);
});
