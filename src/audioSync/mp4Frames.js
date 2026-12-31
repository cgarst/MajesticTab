// audioSync/mp4Frames.js
// Reads where the AAC frames of an .m4a file are, so that a stretch of it can be decoded without the rest: the frames
// are put in a small .m4a of their own (muxM4a, aacFile.js) for decodeAudioData, which every webview has.
// Positions are samples of the audio as a decoder gives it for the whole file: the encoder's priming, which the edit
// list (or iTunes' note) says to leave out, is before sample 0. Pure, tested in Node (tests/audioSync/mp4Frames.test.mjs).

import { boxes, child, typeAt, timescaleOf } from './aacPriming.js';
import { muxM4a, audioSpecificConfig } from './aacFile.js';

export const FRAME = 1024;
const PREROLL_FRAMES = 3; // each AAC frame overlaps the one before it
const TAIL_FRAMES = 1;

const must = (value, what) => { if (!value) throw new Error(`Cannot read this audio in parts: ${what}`); return value; };

function soundTrack(view, u8, moov) {
    for (const trak of boxes(view, u8, moov.body, moov.end)) {
        if (trak.type !== 'trak') continue;
        const mdia = child(view, u8, trak, 'mdia');
        const hdlr = mdia && child(view, u8, mdia, 'hdlr');
        if (hdlr && typeAt(u8, hdlr.body + 8) === 'soun') return { trak, mdia };
    }
    return null;
}

/** The byte position and size of every frame. */
function frameTable(view, u8, stbl, fileSize) {
    const stsz = must(child(view, u8, stbl, 'stsz'), 'no frame sizes');
    const fixed = view.getUint32(stsz.body + 4);
    const count = must(view.getUint32(stsz.body + 8), 'no frames');
    const stco = child(view, u8, stbl, 'stco');
    const co64 = stco ? null : must(child(view, u8, stbl, 'co64'), 'no frame positions');
    const chunks = view.getUint32((stco || co64).body + 4);
    const chunkAt = (i) => (stco ? view.getUint32(stco.body + 8 + 4 * i) : Number(view.getBigUint64(co64.body + 8 + 8 * i)));
    const stsc = must(child(view, u8, stbl, 'stsc'), 'no chunk table');
    const runs = view.getUint32(stsc.body + 4);

    const offsets = new Float64Array(count);
    const sizes = new Uint32Array(count);
    let frame = 0;
    for (let r = 0; r < runs; r++) {
        const entry = stsc.body + 8 + 12 * r;
        const first = view.getUint32(entry) - 1;
        const perChunk = view.getUint32(entry + 4);
        const last = r + 1 < runs ? view.getUint32(entry + 12) - 1 : chunks;
        for (let c = first; c < last && frame < count; c++) {
            let at = chunkAt(c);
            for (let i = 0; i < perChunk && frame < count; i++, frame++) {
                const size = fixed || view.getUint32(stsz.body + 12 + 4 * frame);
                must(at + size <= fileSize, 'the file is cut short');
                offsets[frame] = at;
                sizes[frame] = size;
                at += size;
            }
        }
    }
    must(frame === count, 'the tables disagree');
    return { offsets, sizes, count };
}

/** `{ priming, length|null }` from the edit list, else from iTunes' note, else nothing to trim. */
function trimOf(view, u8, moov, trak, rate) {
    const edts = child(view, u8, trak, 'edts');
    const list = edts && child(view, u8, edts, 'elst');
    if (list) {
        must(view.getUint32(list.body + 4) === 1, 'it has several edits');
        const wide = u8[list.body] === 1;
        const at = list.body + 8;
        const duration = wide ? Number(view.getBigUint64(at)) : view.getUint32(at);
        const start = wide ? Number(view.getBigInt64(at + 8)) : view.getInt32(at + 4);
        must(start >= 0, 'it starts with a gap');
        const movieScale = timescaleOf(view, u8, child(view, u8, moov, 'mvhd'));
        return { priming: start, length: duration ? Math.round(duration * rate / movieScale) : null };
    }
    const udta = child(view, u8, moov, 'udta');
    if (udta) {
        const text = new TextDecoder('latin1').decode(u8.subarray(udta.body, udta.end));
        const note = /iTunSMPB[\s\S]{0,40}? [0-9A-F]{8} ([0-9A-F]{8}) [0-9A-F]{8} ([0-9A-F]{16})/i.exec(text);
        if (note) return { priming: parseInt(note[1], 16), length: parseInt(note[2], 16) };
    }
    return { priming: 0, length: null };
}

/** The track that the movie box `moov` of `u8` describes, in a file of `size` bytes. */
function trackOf(view, u8, moov, size) {    const { trak, mdia } = must(soundTrack(view, u8, moov), 'no sound track');
    const stbl = must(child(view, u8, child(view, u8, mdia, 'minf'), 'stbl'), 'no sample table');
    const stsd = must(child(view, u8, stbl, 'stsd'), 'no sample description');
    const entry = stsd.body + 8;
    must(typeAt(u8, entry + 4) === 'mp4a', 'not AAC');
    const version = view.getUint16(entry + 16);
    must(version < 2, 'an unknown sound description');
    const channels = view.getUint16(entry + 24);
    const inner = { body: entry + (version === 1 ? 52 : 36), end: entry + view.getUint32(entry) };
    // QuickTime puts the descriptor one box deeper, in "wave"
    const wave = child(view, u8, inner, 'wave');
    const esds = must(child(view, u8, inner, 'esds') || (wave && child(view, u8, wave, 'esds')), 'no decoder setup');
    const setup = audioSpecificConfig(u8.slice(esds.body + 4, esds.end));
    must(setup.length >= 2 && setup[0] >> 3 === 2, 'not AAC LC');
    const rate = timescaleOf(view, u8, child(view, u8, mdia, 'mdhd'));
    must(rate >= 8000 && rate <= 48000, 'an unusual sample rate');

    const table = frameTable(view, u8, stbl, size);
    const trim = trimOf(view, u8, moov, trak, rate);
    const most = table.count * FRAME - trim.priming;
    const length = Math.min(trim.length || most, most);
    must(length > 0, 'it is empty');
    return { rate, channels, setup, ...table, priming: trim.priming, length };
}

/**
 * The AAC track of an .m4a / .mp4 file: `{ data, rate, channels, setup, offsets, sizes, count, priming, length }`.
 * Throws for anything that cannot be decoded in parts (not AAC LC in MP4, fragmented, several edits).
 */
export function readAacTrack(data) {
    const u8 = new Uint8Array(data);
    const view = new DataView(data);
    must(u8.length > 16 && typeAt(u8, 4) === 'ftyp', 'not an MP4 file');
    const moov = must(child(view, u8, { body: 0, end: u8.length }, 'moov'), 'no movie box');
    return { data, ...trackOf(view, u8, moov, u8.length) };
}

/** The same for a file that is read in ranges, `{ size, read(start, end) }`: only its movie box is read. No `data`. */
export async function readAacTrackFrom({ size, read }) {
    let at = 0;
    while (at + 8 <= size) {
        const head = await read(at, Math.min(size, at + 16));
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const type = typeAt(head, 4);
        must(at > 0 || type === 'ftyp', 'not an MP4 file');
        let length = view.getUint32(0);
        let header = 8;
        if (length === 1) { length = Number(view.getBigUint64(8)); header = 16; }
        else if (length === 0) length = size - at;
        must(length >= header && at + length <= size, 'the file is cut short');
        if (type === 'moov') {
            const box = (await read(at, at + length)).slice();   // its own buffer, read from position 0
            return trackOf(new DataView(box.buffer), box, { body: header, end: box.length }, size);
        }
        at += length;
    }
    return must(null, 'no movie box');
}

/** Which frames give samples `from` to `from + count`. */
function framesFor(track, from, count) {
    const take = Math.max(0, Math.min(count, track.length - from));
    const start = from + track.priming;
    const first = Math.max(0, Math.floor(start / FRAME) - PREROLL_FRAMES);
    const last = Math.min(track.count, Math.ceil((start + take) / FRAME) + TAIL_FRAMES);
    return { take, start, first, last };
}

/**
 * A small .m4a holding the frames that give samples `from` to `from + count` of the track. Decoding it gives
 * `decodedLength` samples, of which the wanted ones start at `skip` (`take` of them: fewer at the end of the track).
 * `data` holds the file from position `base` on: the whole file unless `sliceM4aFrom` read a part.
 */
export function sliceM4a(track, from, count, data = track.data, base = 0) {
    const { take, start, first, last } = framesFor(track, from, count);
    const packets = [];
    for (let i = first; i < last; i++) packets.push(new Uint8Array(data, track.offsets[i] - base, track.sizes[i]));
    const decodedLength = packets.length * FRAME;
    const bytes = muxM4a({ packets, setup: track.setup, delay: 0, length: decodedLength, rate: track.rate, channels: track.channels });
    return { bytes: bytes.buffer, decodedLength, skip: start - first * FRAME, take };
}

/** `sliceM4a` for a track of `readAacTrackFrom`: reads just the stretch of `source` that holds those frames. */
export async function sliceM4aFrom(source, track, from, count) {
    const { first, last } = framesFor(track, from, count);
    let low = Infinity, high = 0;
    for (let i = first; i < last; i++) {
        low = Math.min(low, track.offsets[i]);
        high = Math.max(high, track.offsets[i] + track.sizes[i]);
    }
    if (!(high > low)) return sliceM4a(track, from, count, new ArrayBuffer(0));
    const read = await source.read(low, high);
    if (read.byteLength !== high - low) throw new Error('Cannot read this audio in parts: the file is cut short');
    const data = read.byteOffset === 0 && read.byteLength === read.buffer.byteLength ? read.buffer : read.slice().buffer;
    return sliceM4a(track, from, count, data, low);
}
