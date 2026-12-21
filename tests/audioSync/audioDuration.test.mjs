// Run with: node --test tests/audioSync/audioDuration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { fragmentedDurationMs } from '../../src/audioSync/audioDuration.js';

const box = (type, ...parts) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
};
const mvhd = (timescale, ticks) => {
    const b = Buffer.alloc(100);
    b.writeUInt32BE(timescale, 12);
    b.writeUInt32BE(ticks, 16);
    return box('mvhd', b);
};

test('a fragmented MP4 gives the length in its header; other files give none', () => {
    const header = mvhd(44100, 9287680);
    assert.equal(fragmentedDurationMs(box('moov', header, box('mvex'))), 210605);
    assert.equal(fragmentedDurationMs(box('moov', header)), null);
    assert.equal(fragmentedDurationMs(box('moov', mvhd(44100, 0), box('mvex'))), null);
    assert.equal(fragmentedDurationMs(Buffer.from('ID3 not an mp4 file')), null);
});
