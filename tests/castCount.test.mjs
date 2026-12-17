import test from 'node:test';
import assert from 'node:assert/strict';
import { addClicks, countInBar, inCountIn, toSong, toStream } from '../src/cast/castCount.js';

test('a count-in adds its own time to the stream and holds the song where it is', () => {
    const lead = { at: 10, length: 2 };
    assert.deepEqual([5, 10, 11, 12, 15].map((s) => toSong(lead, s)), [5, 10, 10, 10, 13]);
    assert.deepEqual([5, 10, 13].map((s) => toStream(lead, s)), [5, 12, 15]);
    assert.deepEqual([9.9, 10, 11.9, 12].map((s) => inCountIn(lead, s)), [false, true, true, false]);
    assert.equal(toStream(null, 7), 7);
    assert.equal(toSong(null, 7), 7);
});

test('the count-in is one bar of the bar Play starts in, at its tempo', () => {
    // A bar of 4 at 120, then a bar of 3 at 60; a tick is a millisecond here
    const beats = [0, 500, 1000, 1500, 2000, 3000, 4000, 5000].map((tick) => ({ tick, accent: [0, 2000, 5000].includes(tick) }));
    const msAt = (tick) => tick;
    assert.deepEqual(countInBar(beats, msAt, 0), { beats: 4, intervalMs: 500, isBeatOne: true });
    assert.deepEqual(countInBar(beats, msAt, 1200), { beats: 4, intervalMs: 500, isBeatOne: false });
    assert.deepEqual(countInBar(beats, msAt, 3500), { beats: 3, intervalMs: 1000, isBeatOne: false });
    assert.equal(countInBar([], msAt, 0), null);
});

test('clicks are mixed in across chunks, kept from clipping and dropped outside the sound', () => {
    const chunks = [new Float32Array(8), new Float32Array(8).fill(0.9)];   // 4 frames each
    const sounds = { accent: new Float32Array([0.5, 0.5]), normal: new Float32Array([0.25]) };
    addClicks(chunks, [{ ms: 3, accent: true }, { ms: 0, accent: false }, { ms: -1, accent: true }, { ms: 99, accent: true }], sounds, 1000);
    assert.deepEqual([...chunks[0]], [0.25, 0.25, 0, 0, 0, 0, 0.5, 0.5]);
    assert.deepEqual([...chunks[1]].slice(0, 2), [1, 1]);
});
