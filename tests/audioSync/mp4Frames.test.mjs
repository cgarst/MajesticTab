// tests/audioSync/mp4Frames.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readAacTrack, sliceM4a, FRAME } from '../../src/audioSync/mp4Frames.js';
import { muxM4a } from '../../src/audioSync/aacFile.js';

const setup = Uint8Array.of(0x12, 0x10); // AAC LC, 44.1 kHz, stereo
const packets = Array.from({ length: 100 }, (_, i) => new Uint8Array(10 + (i % 7)).fill(i));
const delay = 2112;
const length = 90000;
const file = () => muxM4a({ packets, setup, delay, length }).buffer;

test('the frames, the priming and the length of a track are read', () => {
    const track = readAacTrack(file());
    assert.deepEqual([track.rate, track.channels, track.count, track.priming, track.length], [44100, 2, 100, delay, length]);
    assert.deepEqual([...track.setup], [...setup]);
    for (const i of [0, 41, 99]) {
        assert.deepEqual([...new Uint8Array(track.data, track.offsets[i], track.sizes[i])], [...packets[i]]);
    }
});

test('a slice holds the frames around the wanted samples and says where they start', () => {
    const track = readAacTrack(file());
    const slice = sliceM4a(track, 20000, 5000);
    const inner = readAacTrack(slice.bytes);
    const first = Math.floor((20000 + delay) / FRAME) - 3;
    assert.equal(slice.skip, 20000 + delay - first * FRAME);
    assert.equal(slice.take, 5000);
    assert.equal(inner.priming, 0);
    assert.equal(inner.length, slice.decodedLength);
    assert.equal(new Uint8Array(inner.data, inner.offsets[0], 1)[0], first);
    assert.ok(slice.decodedLength >= slice.skip + slice.take);
});

test('a slice at the start has the priming before it, and one at the end is short', () => {
    const track = readAacTrack(file());
    assert.equal(sliceM4a(track, 0, 1000).skip, delay);
    const end = sliceM4a(track, length - 100, 5000);
    assert.equal(end.take, 100);
    assert.ok(end.decodedLength >= end.skip + end.take);
});

test('what is not AAC in MP4 is refused', () => {
    assert.throws(() => readAacTrack(new TextEncoder().encode('ID3 not an mp4 file at all').buffer), /not an MP4/);
});
