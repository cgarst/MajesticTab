import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAudio, DecodeTimeoutError } from '../../src/audioSync/audioDecode.js';

const bytes = () => new ArrayBuffer(8);

test('decodes run one at a time, in the order asked, and the bytes are kept', async () => {
    let running = 0, most = 0;
    const order = [];
    const context = { sampleRate: 48000, async decodeAudioData(copy) { most = Math.max(most, ++running); await new Promise((r) => setTimeout(r, 5)); running--; order.push(new Uint8Array(copy)[0]); return {}; } };
    const files = [1, 2, 3].map((n) => new Uint8Array([n]).buffer);
    await Promise.all(files.map((f) => decodeAudio(f, { context })));
    assert.equal(most, 1);
    assert.deepEqual(order, [1, 2, 3]);
    assert.equal(files[0].byteLength, 1);
});

test('a decode that never finishes is given up with those waiting behind it, and one asked for afterwards runs', async () => {
    const stuck = decodeAudio(bytes(), { context: { decodeAudioData: () => new Promise(() => {}) }, timeoutMs: 20 });
    const waiting = decodeAudio(bytes(), { context: { decodeAudioData: async () => 'ok' } });
    await assert.rejects(stuck, DecodeTimeoutError);
    await assert.rejects(waiting, DecodeTimeoutError);
    assert.equal(await decodeAudio(bytes(), { context: { decodeAudioData: async () => 'ok' } }), 'ok');
});

test('a failed decode does not stop the queue', async () => {
    const bad = decodeAudio(bytes(), { context: { decodeAudioData: async () => { throw new Error('bad'); } } });
    const good = decodeAudio(bytes(), { context: { decodeAudioData: async () => 'ok' } });
    await assert.rejects(bad, /bad/);
    assert.equal(await good, 'ok');
});

test('a decode nobody wants any more when its turn comes is skipped', async () => {
    let calls = 0;
    const context = { decodeAudioData: async () => { calls++; return 'ok'; } };
    assert.equal(await decodeAudio(bytes(), { context, wanted: () => false }), null);
    assert.equal(calls, 0);
});
