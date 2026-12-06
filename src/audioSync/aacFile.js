// audioSync/aacFile.js
// Writes audio as AAC in an .m4a file with the webview's own encoder (WebCodecs), which is the system's, so the app
// brings no encoder and the same code serves every platform that has one. An AAC encoder puts silence in front of the
// audio and does not say how much, so it is measured: a test sound is encoded, decoded and compared. The file's edit list
// then tells a decoder to leave that out, and where the audio ends, so a stem stays in time with the mix it came from.
// The MP4 writing is pure and tested in Node (tests/audioSync/aacFile.test.mjs).

import { decodeAudio } from './audioDecode.js';

export const RATE = 44100;
const CHANNELS = 2;
/** The highest rate every system encoder takes (the one Windows has stops here). */
export const BITRATE = 192000;
const FRAME = 1024;
const BLOCK = 1 << 14;

const config = () => ({ codec: 'mp4a.40.2', sampleRate: RATE, numberOfChannels: CHANNELS, bitrate: BITRATE, aac: { format: 'aac' } });

/** Whether this webview can write AAC. */
export async function aacSupported() {
    try {
        return typeof AudioEncoder === 'function' && (await AudioEncoder.isConfigSupported(config())).supported === true;
    } catch { return false; }
}

// ---- The MP4 file --------------------------------------------------------------------------------------------------

const bytes = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
};
const u8 = (...v) => Uint8Array.from(v);
const u16 = (v) => u8(v >>> 8 & 255, v & 255);
const u32 = (...values) => {
    const out = new Uint8Array(values.length * 4);
    const view = new DataView(out.buffer);
    values.forEach((v, i) => view.setUint32(i * 4, v));
    return out;
};
const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const box = (type, ...parts) => { const body = bytes(...parts); return bytes(u32(body.length + 8), ascii(type), body); };
/** A box that starts with a version byte and three bytes of flags. */
const full = (type, flags, ...parts) => box(type, u32(flags), ...parts);
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

/** An MPEG-4 descriptor: tag, length in one byte (all of these are short), body. */
const descriptor = (tag, ...parts) => { const body = bytes(...parts); return bytes(u8(tag, body.length), body); };

/**
 * Puts AAC packets into an .m4a file.
 * @param {object} file
 * @param {Uint8Array[]} file.packets one raw AAC frame each, of 1024 samples
 * @param {Uint8Array} file.setup the encoder's AudioSpecificConfig
 * @param {number} file.delay samples at the start that are not part of the audio
 * @param {number} file.length samples of audio
 */
export function muxM4a({ packets, setup, delay, length, rate = RATE, channels = CHANNELS, bitrate = BITRATE }) {
    const size = packets.reduce((n, p) => n + p.length, 0);
    const media = packets.length * FRAME;

    const ftyp = box('ftyp', ascii('M4A '), u32(0), ascii('M4A '), ascii('mp42'), ascii('isom'));
    const mdatHead = bytes(u32(size + 8), ascii('mdat'));
    const dataAt = ftyp.length + mdatHead.length;

    const esds = full('esds', 0, descriptor(3, u16(0), u8(0),
        descriptor(4, u8(0x40, 0x15, 0, 0, 0), u32(bitrate, bitrate), descriptor(5, setup)),
        descriptor(6, u8(2))));
    const mp4a = box('mp4a', u8(0, 0, 0, 0, 0, 0), u16(1), u32(0, 0), u16(channels), u16(16), u32(0), u16(rate), u16(0), esds);
    const stbl = box('stbl',
        full('stsd', 0, u32(1), mp4a),
        full('stts', 0, u32(1, packets.length, FRAME)),
        full('stsc', 0, u32(1, 1, packets.length, 1)),
        full('stsz', 0, u32(0, packets.length), u32Array(packets.map((p) => p.length))),
        full('stco', 0, u32(1, dataAt)),
        // Every frame needs the one before it ("roll" -1), as AAC's do. Without this Apple's decoder takes it that
        // nothing says where the audio starts, and leaves out its own encoder's delay on top of the edit list
        full('sgpd', 1 << 24, ascii('roll'), u32(2, 1), u16(0xffff)),
        full('sbgp', 0, ascii('roll'), u32(1, packets.length, 1)));
    const mdia = box('mdia',
        full('mdhd', 0, u32(0, 0, rate, media), u16(0x55c4), u16(0)),
        full('hdlr', 0, u32(0), ascii('soun'), u32(0, 0, 0), u8(0)),
        box('minf', full('smhd', 0, u32(0)), box('dinf', full('dref', 0, u32(1), full('url ', 1))), stbl));
    // The movie counts in samples too, so the edit says exactly which samples are the audio
    const edts = box('edts', full('elst', 0, u32(1, length, delay), u16(1), u16(0)));
    const tkhd = full('tkhd', 7, u32(0, 0, 1, 0, length, 0, 0), u16(0), u16(0), u16(0x100), u16(0), MATRIX, u32(0, 0));
    const mvhd = full('mvhd', 0, u32(0, 0, rate, length, 0x10000), u16(0x100), u16(0), u32(0, 0), MATRIX, u32(0, 0, 0, 0, 0, 0), u32(2));
    const moov = box('moov', mvhd, box('trak', tkhd, edts, mdia));

    const out = new Uint8Array(dataAt + size + moov.length);
    out.set(ftyp, 0);
    out.set(mdatHead, ftyp.length);
    let at = dataAt;
    for (const p of packets) { out.set(p, at); at += p.length; }
    out.set(moov, at);
    return out;
}

/** Like `u32` for a long list, which would not fit in an argument list. */
function u32Array(values) {
    const out = new Uint8Array(values.length * 4);
    const view = new DataView(out.buffer);
    for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i]);
    return out;
}

// ---- Encoding ------------------------------------------------------------------------------------------------------

/**
 * The AudioSpecificConfig in what an encoder gives as its decoder description. Chromium gives it bare; WebKit gives the
 * whole MPEG-4 ES descriptor around it (it starts with tag 3, which no AudioSpecificConfig of AAC starts with).
 */
export function audioSpecificConfig(description) {
    if (description[0] !== 3) return description;
    const find = (at, end) => {
        while (at < end) {
            const tag = description[at++];
            let length = 0;
            let byte;
            do { byte = description[at++]; length = length << 7 | byte & 127; } while (byte & 128);
            if (tag === 5) return description.slice(at, at + length);
            // An ES descriptor has an id and flags before what it holds, a decoder config descriptor 13 bytes
            const found = tag === 3 ? find(at + 3, at + length) : tag === 4 ? find(at + 13, at + length) : null;
            if (found) return found;
            at += length;
        }
        return null;
    };
    const config = find(0, description.length);
    if (!config?.length) throw new Error('The encoder did not say how to read its audio');
    return config;
}

/**
 * Encodes `length` stereo samples to AAC packets. `read(from, count)` gives interleaved floats, a block at a time.
 * Silence follows the audio, so the encoder's delay does not push its end out of the last packet.
 */
async function encodePackets(read, length, { signal, onProgress } = {}) {
    const packets = [];
    let setup = null;
    let failure = null;
    const encoder = new AudioEncoder({
        output: (chunk, meta) => {
            const packet = new Uint8Array(chunk.byteLength);
            chunk.copyTo(packet);
            packets.push(packet);
            const description = meta?.decoderConfig?.description;
            if (description && !setup) setup = new Uint8Array(ArrayBuffer.isView(description) ? description.buffer.slice(description.byteOffset, description.byteOffset + description.byteLength) : description.slice(0));
        },
        error: (e) => { failure = e; },
    });
    try {
        encoder.configure(config());
        const total = length + 8 * FRAME;
        for (let from = 0; from < total; from += BLOCK) {
            if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
            if (failure) throw failure;
            const count = Math.min(BLOCK, total - from);
            const data = new Float32Array(count * CHANNELS);
            if (from < length) data.set(await read(from, Math.min(count, length - from)));
            const audio = new AudioData({ format: 'f32', sampleRate: RATE, numberOfFrames: count, numberOfChannels: CHANNELS, timestamp: Math.round(from * 1e6 / RATE), data });
            encoder.encode(audio);
            audio.close();
            while (encoder.encodeQueueSize > 8 && !failure) await new Promise((r) => setTimeout(r, 4));
            // Not 1 yet: the encoder still has to flush, and the file is put together after that (encodeM4a says 1 when it is done)
            onProgress?.(Math.min(0.95, 0.95 * (from + count) / total));
        }
        await encoder.flush();
        if (failure) throw failure;
    } finally {
        if (encoder.state !== 'closed') encoder.close();
    }
    if (!setup || !packets.length) throw new Error('The encoder gave no audio');
    return { packets, setup: audioSpecificConfig(setup) };
}

/** A sound that matches itself at one offset only: noise from a fixed seed. */
function testSound(length) {
    const out = new Float32Array(length * CHANNELS);
    let seed = 12345;
    for (let i = RATE / 10; i < length - RATE / 10; i++) {
        seed = (seed * 48271) % 2147483647;
        out[2 * i] = out[2 * i + 1] = (seed / 2147483647 - 0.5) * 0.5;
    }
    return out;
}

/** The offset, 0 up to `most`, at which `heard` best matches `sent`. */
export function findDelay(sent, heard, most = 5000) {
    let best = 0;
    let score = -Infinity;
    const from = Math.floor(sent.length / 4);
    const count = Math.min(8192, sent.length - from);
    for (let lag = 0; lag <= most && from + lag + count <= heard.length; lag++) {
        let sum = 0;
        for (let i = from; i < from + count; i++) sum += sent[i] * heard[i + lag];
        if (sum > score) { score = sum; best = lag; }
    }
    return best;
}

async function decodeLeft(file) {
    const audio = await decodeAudio(file.slice().buffer);
    return audio.getChannelData(0);
}

let measured = null;

/** The samples this webview's encoder puts in front of the audio, measured once. */
export function encoderDelay() {
    measured ||= (async () => {
        const length = RATE / 2;
        const sound = testSound(length);
        const { packets, setup } = await encodePackets(async (from, count) => sound.subarray(from * CHANNELS, (from + count) * CHANNELS), length);
        const heard = await decodeLeft(muxM4a({ packets, setup, delay: 0, length: packets.length * FRAME }));
        const sent = new Float32Array(length);
        for (let i = 0; i < length; i++) sent[i] = sound[2 * i];
        return findDelay(sent, heard);
    })().catch((e) => { measured = null; throw e; });
    return measured;
}

/** Encodes `length` stereo samples, read with `read(from, count)`, into the bytes of an .m4a file. */
export async function encodeM4a(read, length, options) {
    const delay = await encoderDelay();
    const { packets, setup } = await encodePackets(read, length, options);
    const file = muxM4a({ packets, setup, delay, length });
    options?.onProgress?.(1);
    return file;
}
