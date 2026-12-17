import test from 'node:test';
import assert from 'node:assert/strict';

import { buildScoreTimeline, TICKS_PER_QUARTER } from '../../src/audioSync/scorePositions.js';
import { scoreNotes } from '../../src/audioSync/scoreEvents.js';
import { audioFeatures, scoreFeatures, SAMPLE_RATE, HOP_MS } from '../../src/audioSync/alignFeatures.js';
import { autoAlign } from '../../src/audioSync/align.js';
import { buildTimelineModel } from '../../src/audioSync/timelineModel.js';
import { doubtOf, DOUBT_AT } from '../../src/audioSync/mapConfidence.js';
import { saveUnchecked, uncheckedMap, saveDoubts, doubtfulIds } from '../../src/audioSync/mapDoubts.js';

// Everything here is made up: a random tune and a recording synthesised from it.

/** A repeatable random number generator. */
function random(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const BAR = TICKS_PER_QUARTER * 4;

function song(seed, bars = 24, tempo = 120) {
    const next = random(seed);
    const played = Array.from({ length: bars }, (_, i) => ({ barIndex: i, start: i * BAR, end: (i + 1) * BAR, num: 4, den: 4, tempoChanges: i ? [] : [{ tick: 0, tempo }] }));
    const timeline = buildScoreTimeline(played);
    const notes = [];
    for (const bar of timeline.bars) {
        const length = bar.endMs - bar.startMs;
        let at = 0;
        while (at < 8) {
            const eighths = Math.min(8 - at, 1 + Math.floor(next() * 3));
            const startMs = bar.startMs + length * at / 8;
            const key = 40 + Math.floor(next() * 30);
            notes.push({ startMs, endMs: startMs + length * eighths / 8, key, velocity: 0.8, drum: false });
            at += eighths;
        }
    }
    return { timeline, notes };
}

/** Plays the notes: `at(scoreMs)` is when each is heard. Plucked tones with three harmonics, `shift` semitones off. */
function render(notes, totalMs, at, { shift = 0, seed = 7 } = {}) {
    const next = random(seed);
    const length = Math.ceil((at(totalMs) + 1000) * SAMPLE_RATE / 1000);
    const out = Float32Array.from({ length }, () => (next() - 0.5) * 0.002);
    for (const note of notes) {
        const hz = 440 * 2 ** ((note.key + shift - 69) / 12);
        const from = Math.round(at(note.startMs) * SAMPLE_RATE / 1000);
        const count = Math.round((at(note.endMs) - at(note.startMs)) * SAMPLE_RATE / 1000);
        for (let i = 0; i < count && from + i < length; i++) {
            const t = i / SAMPLE_RATE;
            const envelope = Math.min(1, t / 0.005) * Math.exp(-t * 4) * Math.min(1, (count - i) / 200);
            let v = 0;
            for (let h = 1; h <= 3; h++) v += Math.sin(2 * Math.PI * hz * h * t) / (h * h);
            out[from + i] += 0.3 * envelope * v;
        }
    }
    return out;
}

const errors = (result, timeline, at) => result.points
    .filter((p) => p.source === 'auto')
    .map((p) => Math.abs(p.timeMs - at(timeline.bars.find((b) => b.barIndex === p.barIndex && b.occurrence === p.occurrence).startMs)))
    .sort((a, b) => a - b);

test('scoreNotes pairs note ons and offs on the score time axis', () => {
    const { timeline } = song(1, 2);
    const types = { noteOn: 1, noteOff: 2 };
    const events = [
        { type: 2, tick: 960, channel: 0, track: 0, noteKey: 60, noteVelocity: 0 },
        { type: 1, tick: 0, channel: 0, track: 0, noteKey: 60, noteVelocity: 127 },
        { type: 1, tick: 1920, channel: 9, track: 1, noteKey: 36, noteVelocity: 64 },
    ];
    const notes = scoreNotes(events, timeline, types);
    assert.deepEqual(notes.map((n) => [n.startMs, n.endMs, n.key, n.drum]), [[0, 500, 60, false], [1000, 1100, 36, true]]);
});

test('audio features find the pitch and the tuning of a tone', () => {
    const note = [{ startMs: 0, endMs: 2000, key: 69, velocity: 1, drum: false }];
    const sharp = audioFeatures(render(note, 2000, (ms) => ms, { shift: 0.3 }), SAMPLE_RATE);
    assert.ok(Math.abs(sharp.tuning - 0.3) < 0.08, `tuning ${sharp.tuning}`);
    const frame = Math.round(200 / HOP_MS);
    const chroma = Array.from(sharp.chroma.slice(frame * 12, frame * 12 + 12));
    assert.equal(chroma.indexOf(Math.max(...chroma)), 9, 'A');
    const score = scoreFeatures(note, 2000);
    assert.equal(score.onset[0], 1);
});

test('maps every bar of a recording with an intro and a different, drifting tempo', () => {
    const { timeline, notes } = song(2);
    // 3.2 s of intro, 4% slower than written, swaying by up to 120 ms
    const at = (ms) => 3200 + ms * 1.04 + 120 * Math.sin(ms / 7000);
    const result = autoAlign({ timeline, notes, samples: render(notes, timeline.totalMs, at), sampleRate: SAMPLE_RATE });
    assert.equal(result.points.length, timeline.bars.length);
    assert.equal(result.shift, 0);
    const off = errors(result, timeline, at);
    assert.ok(off[off.length >> 1] < 30, `median ${off[off.length >> 1]}`);
    assert.ok(off[Math.floor(off.length * 0.95)] < 100, `95th ${off[Math.floor(off.length * 0.95)]}`);
    assert.ok(result.points.every((p, i) => p.source === 'auto' && (!i || p.timeMs > result.points[i - 1].timeMs)));
});

test('finds a recording played in another key', () => {
    const { timeline, notes } = song(3);
    const at = (ms) => 1000 + ms;
    const result = autoAlign({ timeline, notes, samples: render(notes, timeline.totalMs, at, { shift: -2 }), sampleRate: SAMPLE_RATE });
    assert.equal(result.shift, 10);
    assert.ok(errors(result, timeline, at)[result.points.length >> 1] < 30);
});

test('keeps tapped and hand-set points and maps between them', () => {
    const { timeline, notes } = song(4);
    const at = (ms) => 2000 + ms * 0.97;
    const bar = timeline.bars[10];
    const tapped = { id: 'mine', barIndex: 10, occurrence: 0, pos: 0, timeMs: Math.round(at(bar.startMs)) + 25, source: 'tap' };
    const stale = { id: 'old', barIndex: 3, occurrence: 0, pos: 0, timeMs: 1, source: 'auto' };
    const result = autoAlign({ timeline, notes, samples: render(notes, timeline.totalMs, at), sampleRate: SAMPLE_RATE, points: [tapped, stale] });
    assert.deepEqual(result.points.find((p) => p.barIndex === 10), tapped);
    assert.equal(result.points.length, timeline.bars.length);
    assert.ok(result.points.find((p) => p.barIndex === 3).timeMs > 2000, 'the earlier automatic point is replaced');
});

test('maps a score that rests for long stretches while the recording plays on', () => {
    const { timeline, notes } = song(8, 48);
    const at = (ms) => 1500 + ms;
    const bar = (ms) => timeline.bars.findIndex((b) => ms < b.endMs);
    const resting = (i) => (i >= 14 && i < 24) || (i >= 28 && i < 40);
    const part = notes.filter((n) => !resting(bar(n.startMs)));
    // The other players: busy all the way through the part's rests
    const others = song(77, 48).notes.filter((n) => resting(bar(n.startMs)));
    const samples = render([...part, ...others], timeline.totalMs, at);
    const result = autoAlign({ timeline, notes: part, samples, sampleRate: SAMPLE_RATE });
    assert.equal(result.points.length, timeline.bars.length);
    const off = errors(result, timeline, at);
    assert.ok(off.at(-1) < 100, `worst ${off.at(-1)}`);
    const doubtful = new Set(result.doubtful.map((d) => d.id));
    assert.ok(result.points.filter((p) => resting(p.barIndex)).every((p) => doubtful.has(p.id)), 'bars of rest are worth checking');
});

test('refuses a recording of something else, silence, and points out of order', () => {
    const { timeline, notes } = song(5);
    const other = song(99, 30, 97);
    const samples = render(other.notes, other.timeline.totalMs, (ms) => ms);
    assert.throws(() => autoAlign({ timeline, notes, samples, sampleRate: SAMPLE_RATE }), { code: 'no-fit' });
    assert.throws(() => autoAlign({ timeline, notes, samples: new Float32Array(samples.length), sampleRate: SAMPLE_RATE }), { code: 'silent' });
    const crossed = [{ id: 'a', barIndex: 2, timeMs: 9000, source: 'tap' }, { id: 'b', barIndex: 8, timeMs: 3000, source: 'tap' }];
    assert.throws(() => autoAlign({ timeline, notes, samples, sampleRate: SAMPLE_RATE, points: crossed }), { code: 'anchors' });
});

test('a refusal names the two lengths when they are far apart', () => {
    const { timeline, notes } = song(5);
    const refused = (ms) => {
        const other = song(99, 30, 97);
        const samples = new Float32Array(Math.round(ms / 1000 * SAMPLE_RATE));
        const heard = render(other.notes, other.timeline.totalMs, (t) => t);
        for (let i = 0; i < samples.length; i++) samples[i] = heard[i % heard.length];
        try { autoAlign({ timeline, notes, samples, sampleRate: SAMPLE_RATE }); } catch (e) { return e; }
        return assert.fail('mapped');
    };
    assert.match(refused(timeline.totalMs * 1.5).detail, /^The tab is \d+:\d\d and the recording is \d+:\d\d\. The tab may be incomplete/);
    assert.match(refused(timeline.totalMs * 0.7).detail, /Check the tab’s repeats and tempo/);
    assert.equal(refused(timeline.totalMs * 1.02).detail, undefined);
});

test('a doubt flags its point on the timeline until the point moves', () => {
    const held = new Map();
    const storage = { getItem: (k) => held.get(k) ?? null, setItem: (k, v) => held.set(k, v), removeItem: (k) => held.delete(k) };
    const media = { kind: 'local', audioId: 'a1' };
    const points = [{ id: 'p0', barIndex: 0, occurrence: 0, pos: 0, timeMs: 100, source: 'auto' }, { id: 'p1', barIndex: 1, occurrence: 0, pos: 0, timeMs: 2100, source: 'auto' }];
    saveDoubts('song', media, [{ id: 'p1', timeMs: 2100 }], storage);
    const doubtful = doubtfulIds('song', media, points, storage);
    assert.deepEqual([...doubtful], ['p1']);
    const model = buildTimelineModel({ timeline: song(6, 2).timeline, points, axis: 'bars', doubtful });
    assert.deepEqual(model.markers.map((m) => m.flag), [null, 'unsure']);
    assert.equal(doubtfulIds('song', media, [{ ...points[1], timeMs: 2150, source: 'manual' }], storage).size, 0);
    saveDoubts('song', media, [], storage);
    assert.equal(held.size, 0);
});

test('doubts a passage where another place would do as well and the sounds disagree', () => {
    const sure = { onsets: 7, near: 8, spread: 8, snapped: 1, margin80: 12, margin240: 35, margin600: 90 };
    const unsure = { onsets: 2, near: 8, spread: 45, snapped: 0, margin80: 0.1, margin240: 0.3, margin600: 1 };
    const bars = Array.from({ length: 30 }, (_, i) => ({ ...(i >= 12 && i < 20 ? unsure : sure), edge: Math.min(i, 29 - i) }));
    const doubt = doubtOf(bars);
    assert.ok(doubt.slice(12, 20).every((d) => d >= DOUBT_AT), `inside ${doubt.slice(12, 20).map((d) => d.toFixed(2))}`);
    assert.ok([...doubt.slice(4, 8), ...doubt.slice(24, 28)].every((d) => d < DOUBT_AT / 2));
});

test('an unchecked mapping holds until its points change, and keeps what discarding brings back', () => {
    const held = new Map();
    const storage = { getItem: (k) => held.get(k) ?? null, setItem: (k, v) => held.set(k, v), removeItem: (k) => held.delete(k) };
    const media = { kind: 'local', audioId: 'a1' };
    const points = [{ barIndex: 0, occurrence: 0, timeMs: 100 }, { barIndex: 1, occurrence: 0, timeMs: 2100 }];
    saveUnchecked('song', media, points, [], storage);
    assert.deepEqual(uncheckedMap('song', media, [...points].reverse(), storage), { previous: [] });
    assert.equal(uncheckedMap('song', media, [points[0], { ...points[1], timeMs: 2150 }], storage), null);
    saveUnchecked('song', media, null, [], storage);
    assert.equal(held.size, 0);
});
