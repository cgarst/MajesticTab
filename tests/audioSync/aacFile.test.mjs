// Run with: node --test tests/audioSync/aacFile.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { muxM4a, findDelay, aacSupported, audioSpecificConfig } from '../../src/audioSync/aacFile.js';

const text = (b, at) => String.fromCharCode(...b.subarray(at, at + 4));

/** The boxes inside `from..to`, by name. */
function boxes(b, from = 0, to = b.length) {
    const view = new DataView(b.buffer, b.byteOffset);
    const out = {};
    for (let at = from; at < to; at += view.getUint32(at)) {
        assert.ok(view.getUint32(at) >= 8 && at + view.getUint32(at) <= to, `box at ${at}`);
        out[text(b, at + 4)] = { from: at + 8, to: at + view.getUint32(at) };
    }
    return out;
}
const inside = (b, path) => path.split('/').reduce((box, name) => boxes(b, box.from, box.to)[name], { from: 0, to: b.length });
const words = (b, box) => { const view = new DataView(b.buffer, b.byteOffset); return Array.from({ length: (box.to - box.from) >> 2 }, (_, i) => view.getUint32(box.from + 4 * i)); };

const packets = [Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5), Uint8Array.of(6, 7, 8, 9)];
const file = muxM4a({ packets, setup: Uint8Array.of(0x12, 0x10), delay: 100, length: 2000 });

test('the file holds the packets where its tables say', () => {
    const top = boxes(file);
    assert.deepEqual(Object.keys(top), ['ftyp', 'mdat', 'moov']);
    const stbl = 'moov/trak/mdia/minf/stbl';
    const at = words(file, inside(file, `${stbl}/stco`))[2];
    assert.equal(at, top.mdat.from);
    assert.deepEqual([...file.subarray(at, top.mdat.to)], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(words(file, inside(file, `${stbl}/stsz`)), [0, 0, 3, 3, 2, 4]);
    assert.deepEqual(words(file, inside(file, `${stbl}/stts`)), [0, 1, 3, 1024]);
});

test('the edit list leaves out the delay and ends where the audio ends', () => {
    assert.deepEqual(words(file, inside(file, 'moov/trak/edts/elst')), [0, 1, 2000, 100, 0x10000]);
    // Movie and media both count samples
    assert.equal(words(file, inside(file, 'moov/mvhd'))[3], 44100);
    assert.equal(words(file, inside(file, 'moov/mvhd'))[4], 2000);
    assert.deepEqual(words(file, inside(file, 'moov/trak/mdia/mdhd')).slice(3, 5), [44100, 3072]);
});

test('the delay is the offset at which the decoded sound matches', () => {
    const sent = Float32Array.from({ length: 12000 }, (_, i) => Math.sin(i * i * 0.001));
    const heard = new Float32Array(16000);
    heard.set(sent, 2112);
    assert.equal(findDelay(sent, heard), 2112);
});

test('without an encoder nothing claims to write AAC', async () => {
    assert.equal(await aacSupported(), false);
});

test('the AudioSpecificConfig is taken out of the descriptor WebKit gives', () => {
    const bare = Uint8Array.of(0x12, 0x10);
    assert.deepEqual(audioSpecificConfig(bare), bare);
    // As WKWebView's encoder gives it, with four byte lengths
    const wrapped = Uint8Array.from(('03 80 80 80 22 00 00 00 04 80 80 80 14 40 14 00 18 00 00 00 00 00 00 00 00 00 '
        + '05 80 80 80 02 12 10 06 80 80 80 01 02').split(' '), (hex) => parseInt(hex, 16));
    assert.deepEqual(audioSpecificConfig(wrapped), bare);
    assert.throws(() => audioSpecificConfig(Uint8Array.of(3, 3, 0, 0, 0)));
});

test('every frame is said to need the one before it, so Apple\'s decoder adds no delay of its own', () => {
    const packets = [new Uint8Array(4), new Uint8Array(5), new Uint8Array(6)];
    const text = Buffer.from(muxM4a({ packets, setup: Uint8Array.of(0x12, 0x10), delay: 2112, length: 100 })).toString('latin1');
    const groups = Buffer.from(text.slice(text.indexOf('sbgp') + 4, text.indexOf('sbgp') + 24), 'latin1');
    assert.ok(text.includes('sgpd'));
    assert.equal(groups.toString('latin1', 4, 8), 'roll');
    assert.equal(groups.readUInt32BE(12), packets.length);
});
