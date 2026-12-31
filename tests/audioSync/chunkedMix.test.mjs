// tests/audioSync/chunkedMix.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../src/audioSync/chunkMixer.worklet.js';
import { createChunkedMixSource, CHUNK_SECONDS } from '../../src/audioSync/chunkedMixSource.js';
import { muxM4a } from '../../src/audioSync/aacFile.js';

const RATE = 44100;
const BLOCK = 128;
const packets = Array.from({ length: Math.ceil(30 * RATE / 1024) }, () => new Uint8Array(4));
const data = muxM4a({ packets, setup: Uint8Array.of(0x12, 0x10), delay: 0, length: 30 * RATE }).buffer;

/** A source with the real mixer behind a stand-in context. Every decoded sample of every part is 0.25. */
async function make({ contextRate = RATE, decode, part = { data } } = {}) {
    const gainNode = () => ({ gain: { value: 1 }, connect() {}, disconnect() {} });
    const ctx = { currentTime: 0, sampleRate: contextRate, state: 'running', destination: {}, createGain: gainNode, resume: async () => {} };
    const sent = [];
    let node;
    const mixer = new globalThis.ChunkMixer((m) => node.port.onmessage({ data: m }), contextRate);
    node = { port: { postMessage: (m) => { sent.push(m); mixer.message(m); } }, connect() {}, disconnect() {} };
    const source = createChunkedMixSource({
        id: 'a', base: { id: 'a', name: 'A', ...part }, stems: [{ id: 'b', name: 'B', ...part }], mutableBase: true, context: ctx,
        loadStretcher: async () => null, loadMixer: async () => () => node,
        decode: decode || (async (bytes) => {
            // as long as the slice has frames, which its stsz box says
            const at = new TextDecoder('latin1').decode(new Uint8Array(bytes)).indexOf('stsz');
            const samples = new Float32Array(new DataView(bytes).getUint32(at + 12) * 1024).fill(0.25);
            return { length: samples.length, numberOfChannels: 2, getChannelData: () => samples };
        }),
    });
    await source.ready();
    const settle = () => new Promise((r) => setTimeout(r, 5));
    const run = async (seconds) => {
        let out = new Float32Array(BLOCK);
        for (let i = 0; i < Math.round(seconds * contextRate / BLOCK); i++) {
            out = new Float32Array(BLOCK);
            mixer.render(out, new Float32Array(BLOCK), ctx.currentTime);
            ctx.currentTime += BLOCK / contextRate;
            if (i % 100 === 0) await settle();
        }
        return out;
    };
    return { ctx, source, sent, mixer, run, settle };
}

test('every part that is on is heard, from one position, across chunk boundaries', async () => {
    const { source, run, mixer } = await make();
    await source.setPartEnabled('b', true);
    await source.play();
    const out = await run(CHUNK_SECONDS * 2 + 1);
    assert.ok(Math.abs(out[BLOCK - 1] - 0.5) < 1e-4);
    assert.ok(Math.abs(source.getTimeMs() / 1000 - (CHUNK_SECONDS * 2 + 1)) < 0.1);
    assert.ok(mixer.chunks.size <= 4, `holds ${mixer.chunks.size} chunks`);
    source.destroy();
});

test('parts that are read in ranges play the same, and are never read whole', async () => {
    const sizes = [];
    const part = { size: data.byteLength, read: async (start, end) => { sizes.push(end - start); return new Uint8Array(data.slice(start, end)); } };
    const { source, run } = await make({ part });
    await source.setPartEnabled('b', true);
    await source.play();
    const out = await run(CHUNK_SECONDS + 1);
    assert.ok(Math.abs(out[BLOCK - 1] - 0.5) < 1e-4);
    assert.ok(Math.max(...sizes) < data.byteLength, `read ${Math.max(...sizes)} of ${data.byteLength} at once`);
    source.destroy();
});

test('switching a part off only changes its gain', async () => {
    const { source, run, sent } = await make();
    await source.setPartEnabled('b', true);
    await source.play();
    await run(1);
    const starts = sent.filter((m) => m.type === 'start').length;
    await source.setPartEnabled('a', false);
    const out = await run(1);
    assert.ok(Math.abs(out[BLOCK - 1] - 0.25) < 1e-4);
    assert.equal(sent.filter((m) => m.type === 'start').length, starts);
    source.destroy();
});

test('a seek stalls until its chunk is decoded, then goes on from there', async () => {
    const { source, run } = await make({ contextRate: 48000 });
    await source.play();
    await run(1);
    source.seek(22000);
    await run(2);
    assert.equal(source.isBuffering(), false);
    assert.ok(Math.abs(source.getTimeMs() - 24000) < 150, `at ${source.getTimeMs()}`);
    source.destroy();
});

test('it stops at the end', async () => {
    const { source, run, settle } = await make();
    let ended = false;
    source.on((e) => { if (e.type === 'ended') ended = true; });
    source.seek(29000);
    await source.play();
    await run(2);
    await settle();
    assert.equal(ended, true);
    assert.equal(source.isPlaying(), false);
    assert.equal(source.getTimeMs(), 30000);
    source.destroy();
});

test('a decoder that gives a different length is refused', async () => {
    await assert.rejects(make({ decode: async () => ({ length: 3, numberOfChannels: 1, getChannelData: () => new Float32Array(3) }) }), /as expected/);
});
