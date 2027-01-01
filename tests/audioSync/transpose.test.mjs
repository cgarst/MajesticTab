// Transpose on a recording: the pitch path each source plays through, and the clock that allows for its delay.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../src/audioSync/chunkMixer.worklet.js';
import { connectPitchPath, pitchDelayMs, clampTranspose } from '../../src/audioSync/pitchPath.js';
import { createDecodedMixSource } from '../../src/audioSync/decodedMixSource.js';
import { applyScoreAdaptation } from '../../src/utils/tabAdapter.js';

const makeNode = (kind, more = {}) => {
    const node = { kind, to: [], connect(n) { node.to.push(n); }, disconnect() { node.to = []; }, ...more };
    return node;
};
function fakeContext() {
    const ctx = {
        currentTime: 10, state: 'running', sources: [], stretchers: [], destination: makeNode('destination'), resume: async () => {},
        createGain: () => makeNode('gain', { gain: { value: 1, setTargetAtTime() {}, cancelScheduledValues() {} } }),
        createDelay: () => makeNode('delay', { delayTime: { value: 0 } }),
        createBufferSource() {
            const node = makeNode('source', { playbackRate: { value: 1 }, start(when, from) { node.from = from; }, stop() {} });
            ctx.sources.push(node);
            return node;
        },
        decodeAudioData: async (buf) => ({ duration: buf.byteLength }),
    };
    return ctx;
}
class Stretch {
    constructor({ context }) {
        Object.assign(this, makeNode('stretch', { playbackRate: { value: 1 }, pitch: { value: 1 } }));
        this.connect = (n) => this.to.push(n);
        context.stretchers.push(this);
    }
}
/** What a node goes through on its way out: `[stretcher pitches, seconds of delay]`. */
function wayOut(node) {
    const pitches = [];
    let delay = 0;
    for (let n = node; n && n.kind !== 'destination' && n.kind !== 'out'; n = n.to[0]) {
        if (n.kind === 'stretch') pitches.push(Number(n.pitch.value.toFixed(4)));
        if (n.kind === 'delay') delay += n.delayTime.value;
    }
    return [pitches, delay];
}
const path = (rate, semitones, withDry = true) => {
    const ctx = fakeContext();
    const wet = makeNode('wet'), dry = makeNode('dry'), out = makeNode('out');
    const made = connectPitchPath({ ctx, SoundTouchNode: Stretch, rate, semitones, out, wet: (n) => wet.connect(n), dry: withDry ? (n) => dry.connect(n) : null });
    return { ctx, made, wet: wayOut(wet), dry: wayOut(dry) };
};

test('no stretcher at 100% without a shift, and one for everything at a practice rate', () => {
    const plain = path(1, 0);
    assert.equal(plain.ctx.stretchers.length, 0);
    assert.equal(plain.made.delaySec, 0);
    const slow = path(0.75, 0);
    assert.equal(slow.ctx.stretchers.length, 1);
    assert.deepEqual([slow.wet[0], slow.dry[0]], [[1], [1]]);
});

test('a shift goes round the drums, which wait as long as the stretcher holds the rest back', () => {
    const { ctx, made, wet, dry } = path(1, -2);
    assert.equal(ctx.stretchers.length, 1);
    assert.deepEqual(wet, [[0.8909], 0]);
    assert.deepEqual(dry[0], []);
    assert.equal(dry[1], made.delaySec);
});

test('shifted and slowed, both ways out are as late as each other', () => {
    for (const [rate, semitones] of [[0.5, -3], [0.75, 4], [1.25, -5]]) {
        const { made, wet, dry } = path(rate, semitones);
        assert.deepEqual(dry[0], [1]);
        assert.ok(Math.abs(wet[1] + pitchDelayMs(rate, semitones) / 1000 - made.delaySec) < 1e-9);
        assert.ok(Math.abs(dry[1] + pitchDelayMs(rate) / 1000 - made.delaySec) < 1e-9);
    }
});

test('the delay is never nothing with a stretcher in the path, above 100% too', () => {
    for (const rate of [0.5, 0.9, 1, 1.25, 2]) for (const n of [-12, -1, 1, 12]) assert.ok(pitchDelayMs(rate, n) > 80, `${rate} ${n}`);
    assert.ok(path(1.25, 0).made.delaySec > 0.1);
    assert.deepEqual([clampTranspose(-20), clampTranspose('x'), clampTranspose(3)], [-12, 0, 3]);
});

test('a stem set transposes while it plays: same place, drums unshifted, clock behind by the delay', async () => {
    const ctx = fakeContext();
    const file = (id, extra) => ({ id, name: id, data: new ArrayBuffer(100), durationMs: 100000, ...extra });
    const src = createDecodedMixSource({ id: 'a', context: ctx, loadStretcher: async () => Stretch, mutableBase: true, base: file('drums', { unpitched: true }), stems: [file('guitar')] });
    await src.ready();
    await src.setPartEnabled('guitar', true);
    await src.play();
    ctx.currentTime += 5;
    const before = src.getTimeMs();
    src.setTranspose(-2);
    const [drums, guitar] = ctx.sources.slice(-2);
    assert.ok(Math.abs(drums.from * 1000 - before) < 60);
    assert.equal(drums.from, guitar.from);
    assert.deepEqual([wayOut(drums)[0], wayOut(guitar)[0]], [[], [0.8909]]);
    ctx.currentTime += 2;
    assert.ok(Math.abs(src.getTimeMs() - (before + 2000 - 20 - pitchDelayMs(1, -2))) < 60);
    const made = ctx.sources.length;
    src.setTranspose(-2);
    assert.equal(ctx.sources.length, made);
    src.setTranspose(0);
    assert.deepEqual(wayOut(ctx.sources.at(-1)), [[], 0]);
    src.destroy();
});

test('the mixer sends dry parts to the second output', () => {
    const mixer = new globalThis.ChunkMixer(() => {}, 1000);
    const flat = (v) => [new Float32Array(100).fill(v), new Float32Array(100).fill(v)];
    mixer.message({ type: 'setup', chunkLength: 100, total: 100, gains: [1, 1], dry: [false, true] });
    mixer.message({ type: 'chunk', index: 0, parts: [flat(0.25), flat(0.5)] });
    mixer.message({ type: 'start', gen: 1, pos: 0, step: 1, when: 0 });
    const out = Array.from({ length: 4 }, () => new Float32Array(10));
    mixer.render(out[0], out[1], 0, out[2], out[3]);
    assert.deepEqual(out.map((o) => o[5]), [0.25, 0.25, 0.5, 0.5]);
});

test('only Transpose reports a shift for the recording', () => {
    const score = () => {
        const staff = { capo: 0, stringTuning: { tunings: [64, 59, 55, 50, 45, 40], name: '', finish() {} } };
        staff.bars = [{ voices: [{ beats: [{ playbackStart: 0, notes: [{ string: 1, fret: 3, isStringed: true }] }] }] }];
        return { tempo: 120, masterBars: [{ calculateDuration: () => 3840 }], tracks: [{ name: 'Guitar', staves: [staff], playbackInfo: { program: 29 } }] };
    };
    const fit = (method) => applyScoreAdaptation(score(), { enabled: true, tuningName: 'D Standard', method }, 'guitar');
    assert.equal(fit('transpose').transpose, -2);
    assert.equal(fit('shift').transpose, undefined);
});

const STANDARD = [64, 59, 55, 50, 45, 40];
const SEVEN = [...STANDARD, 35];
/** A score of `[tuning, notes as [string from the lowest, fret], program]`, one note to a beat. */
function band(...parts) {
    const tracks = parts.map(([tunings, notes, program = 29], i) => {
        const staff = { capo: 0, transpositionPitch: 0, stringTuning: { tunings: [...tunings], name: '', finish() {} } };
        const made = notes.map(([string, fret]) => ({
            string, fret, isStringed: true,
            get pitch() { const t = staff.stringTuning.tunings; return t[t.length - this.string] + this.fret; },
        }));
        staff.bars = [{ voices: [{ beats: made.map((n, b) => ({ playbackStart: b * 960, notes: [n] })) }] }];
        return { name: `Guitar ${i}`, staves: [staff], playbackInfo: { program }, made };
    });
    return { tempo: 120, masterBars: [{ calculateDuration: () => 3840 }], tracks };
}
const transpose = (score, tuningName = 'E Standard') => applyScoreAdaptation(score, { enabled: true, tuningName, method: 'transpose' }, 'guitar');
const heard = (track) => track.made.map((n) => n.pitch);

test('a 7-string tab that uses its low string goes up to a 6-string, every note by the same interval', () => {
    const score = band([SEVEN, [[1, 0], [1, 3], [2, 2], [4, 5], [6, 2], [7, 3]]], [STANDARD, [[1, 3], [6, 0]]]);
    const before = score.tracks.map(heard);
    const sum = transpose(score);
    assert.equal(sum.transpose, 5);
    assert.equal(sum.unplayable, 0);
    score.tracks.forEach((t, i) => assert.deepEqual(heard(t), before[i].map((p) => p + 5)));
    // The low strings keep their frets
    assert.deepEqual(score.tracks[0].made.slice(0, 4).map((n) => [n.string, n.fret]), [[1, 0], [1, 3], [2, 2], [4, 5]]);
});

test('a 7-string tab that stays within the guitar keeps its pitch', () => {
    const score = band([SEVEN, [[1, 7], [2, 0], [7, 3]]]);
    const before = heard(score.tracks[0]);
    assert.equal(transpose(score).transpose, 0);
    assert.deepEqual(heard(score.tracks[0]), before);
});

test('a synth track with an odd tuning does not set the interval, and follows it', () => {
    const odd = [76, 71, 67, 62, 57, 52];
    const still = band([STANDARD, [[1, 0], [3, 2]]], [odd, [[3, 2]], 95]);
    const before = still.tracks.map(heard);
    assert.equal(transpose(still).transpose, 0);
    assert.deepEqual(still.tracks.map(heard), before);
    const down = band([STANDARD, [[1, 0], [3, 2]]], [odd, [[3, 2]], 95]);
    assert.equal(transpose(down, 'D Standard').transpose, -2);
    assert.deepEqual(heard(down.tracks[0]), before[0].map((p) => p - 2));
    assert.deepEqual(down.tracks[0].made.map((n) => n.fret), [0, 2]);
    assert.deepEqual(heard(down.tracks[1]), before[1].map((p) => p - 2));
});
