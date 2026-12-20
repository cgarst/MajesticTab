// Run with: node --test tests/audioSync/needsAudio.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { saveRecord } from '../../src/audioSync/syncStore.js';
import { videosNeedingAudio, checkAudioFit, videoLink } from '../../src/audioSync/needsAudio.js';

function fakeStorage() {
    const m = new Map();
    return {
        get length() { return m.size; },
        key: (i) => [...m.keys()][i] ?? null,
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
        removeItem: (k) => m.delete(k)
    };
}
const pts = [
    { id: 'a', barIndex: 0, occurrence: 0, pos: 0, timeMs: 1000, source: 'tap' },
    { id: 'b', barIndex: 4, occurrence: 0, pos: 0, timeMs: 61000, source: 'tap' }
];
const local = { kind: 'local', audioId: 'u1', name: 'take.m4a', durationMs: 90000, fingerprint: 'ff' };

test('a mapped video with no audio is listed', () => {
    const s = fakeStorage();
    saveRecord('Song', { kind: 'youtube', videoId: 'abc123', label: 'Studio' }, pts, s, 1);
    assert.deepEqual(videosNeedingAudio('Song', s), [{ videoId: 'abc123', label: 'Studio', pointCount: 2, lastPointMs: 61000 }]);
});

test('a video whose map was copied onto audio is not listed', () => {
    const s = fakeStorage();
    saveRecord('Song', { kind: 'youtube', videoId: 'abc123' }, pts, s, 1);
    saveRecord('Song', { ...local, origin: { fromVideoId: 'abc123', fromSongKey: 'Song', copiedAt: 2 } }, pts, s, 2);
    assert.deepEqual(videosNeedingAudio('Song', s), []);
});

test('local recordings and other songs are not listed', () => {
    const s = fakeStorage();
    saveRecord('Song', local, pts, s, 1);
    saveRecord('Other', { kind: 'youtube', videoId: 'zzz' }, pts, s, 1);
    assert.deepEqual(videosNeedingAudio('Song', s), []);
});

test('audio shorter than the map does not fit; slack and unknown lengths do', () => {
    assert.equal(checkAudioFit(30000, { lastPointMs: 61000 }).fits, false);
    assert.match(checkAudioFit(30000, { lastPointMs: 61000 }).warning, /0:30 long.*reaches 1:01/);
    assert.equal(checkAudioFit(60000, { lastPointMs: 61000 }).fits, true);
    assert.equal(checkAudioFit(null, { lastPointMs: 61000 }).fits, true);
});

test('a different length than the pack recorded warns', () => {
    const r = checkAudioFit(252000, { lastPointMs: 61000, durationMs: 238000 });
    assert.equal(r.fits, false);
    assert.match(r.warning, /4:12 long.*3:58/);
    assert.equal(checkAudioFit(239000, { lastPointMs: 61000, durationMs: 238000 }).fits, true);
});

test('the video link', () => {
    assert.equal(videoLink('abc123'), 'https://www.youtube.com/watch?v=abc123');
});
