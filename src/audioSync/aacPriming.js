// aacPriming.js
// Apple's decoder (WebKit on macOS and iOS) takes the better part of a minute on a ten minute AAC file when it is
// decoded at the file's own sample rate and has priming (encoder lead-in) to trim: it clears what is left of the output
// again and again, so the time grows with the square of the length. At any other rate, or with no priming to trim, the
// same file takes under half a second. Other engines do not do this, and nothing here changes what they decode.
//
// Where the priming is in an MP4 edit list, a copy of the file is decoded with that entry set to start at 0, and the
// priming samples are cut from the result. Whether cutting them gives what the decoder would have given is checked once
// on the device with a short clip. Other AAC files (priming noted elsewhere or nowhere, or the check failing) are
// decoded at the other common rate, which leaves the trimming to the decoder.

import { PRIMING_CLIP, PRIMING_CLIP_RATE } from './aacPrimingClip.js';

const CONTAINERS = new Set(['moov', 'trak', 'edts', 'mdia', 'minf', 'stbl', 'udta', 'meta', 'ilst', '----']);
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** True on WebKit built on Apple's audio frameworks: Safari and the apps' webview on macOS and iOS. */
export function isAppleWebKit(nav = globalThis.navigator) {
    const ua = nav?.userAgent || '';
    return nav?.vendor === 'Apple Computer, Inc.' && /AppleWebKit/.test(ua) && !/Linux|Android|Chrome\/|Chromium|Edg\//.test(ua);
}

export const typeAt = (u8, at) => String.fromCharCode(u8[at], u8[at + 1], u8[at + 2], u8[at + 3]);

export function* boxes(view, u8, from, to) {
    for (let at = from; at + 8 <= to;) {
        let size = view.getUint32(at);
        let head = 8;
        if (size === 1 && at + 16 <= to) { size = Number(view.getBigUint64(at + 8)); head = 16; }
        else if (size === 0) size = to - at;
        if (size < head || at + size > to) return;
        yield { type: typeAt(u8, at + 4), body: at + head, end: at + size };
        at += size;
    }
}

export const child = (view, u8, box, type) => {
    for (const b of boxes(view, u8, box.body, box.end)) if (b.type === type) return b;
    return null;
};

// mvhd and mdhd: the timescale follows the version, flags and the two times
export const timescaleOf = (view, u8, box) => view.getUint32(box.body + (u8[box.body] === 1 ? 20 : 12));

function hasText(u8, box, text) {
    const codes = [...text].map((c) => c.charCodeAt(0));
    for (let at = box.body; at + codes.length <= box.end; at++) if (codes.every((c, i) => u8[at + i] === c)) return true;
    return false;
}

/**
 * What `data` is, as far as this matters: null when it is not AAC (or cannot be read), else
 * `{ rate, priming, elst }`. `priming` is 0 when there is nothing to trim; `elst` locates the edit list entry that
 * gives it, and is null when the trimming is left to something else (then `priming` is null: unknown).
 */
export function readAac(data) {
    try {
        const u8 = new Uint8Array(data);
        const view = new DataView(data);
        if (u8.length < 16) return null;
        // Raw AAC in ADTS frames, which has no place to note priming
        if (u8[0] === 0xff && (u8[1] & 0xf6) === 0xf0) {
            const rate = AAC_RATES[(u8[2] >> 2) & 0x0f];
            return rate ? { rate, priming: null, elst: null } : null;
        }
        if (typeAt(u8, 4) !== 'ftyp') return null;
        const moov = child(view, u8, { body: 0, end: u8.length }, 'moov');
        if (!moov) return null;
        const movieScale = timescaleOf(view, u8, child(view, u8, moov, 'mvhd'));
        const udta = child(view, u8, moov, 'udta');
        const noted = Boolean(udta && hasText(u8, udta, 'iTunSMPB'));
        for (const trak of boxes(view, u8, moov.body, moov.end)) {
            if (trak.type !== 'trak') continue;
            const mdia = child(view, u8, trak, 'mdia');
            if (!mdia || typeAt(u8, child(view, u8, mdia, 'hdlr').body + 8) !== 'soun') continue;
            const stsd = child(view, u8, child(view, u8, child(view, u8, mdia, 'minf'), 'stbl'), 'stsd');
            if (typeAt(u8, stsd.body + 12) !== 'mp4a') return null;
            const rate = timescaleOf(view, u8, child(view, u8, mdia, 'mdhd'));
            const unknown = { rate, priming: null, elst: null };
            const edts = child(view, u8, trak, 'edts');
            const list = edts && child(view, u8, edts, 'elst');
            if (noted || !list || view.getUint32(list.body + 4) !== 1) return unknown;
            const wide = u8[list.body] === 1;
            const at = list.body + 8;
            const duration = wide ? Number(view.getBigUint64(at)) : view.getUint32(at);
            const start = wide ? Number(view.getBigInt64(at + 8)) : view.getInt32(at + 4);
            if (start === 0) return { rate, priming: 0, elst: null };
            if (start < 0) return unknown;
            return { rate, priming: start, elst: { at, wide, duration, movieScale } };
        }
        return null;
    } catch {
        return null;
    }
}

/** A copy of `data` whose edit list starts at the first sample and runs as much longer. */
export function withoutPriming(data, { rate, priming, elst }) {
    const copy = data.slice(0);
    const view = new DataView(copy);
    const duration = elst.duration + Math.ceil((priming * elst.movieScale) / rate);
    if (elst.wide) {
        view.setBigUint64(elst.at, BigInt(duration));
        view.setBigInt64(elst.at + 8, 0n);
    } else {
        view.setUint32(elst.at, duration);
        view.setInt32(elst.at + 4, 0);
    }
    return copy;
}

/** `buffer` without its first `count` samples. */
export function dropStart(buffer, count, create = (options) => new AudioBuffer(options)) {
    const out = create({ numberOfChannels: buffer.numberOfChannels, length: buffer.length - count, sampleRate: buffer.sampleRate });
    for (let c = 0; c < buffer.numberOfChannels; c++) out.copyToChannel(buffer.getChannelData(c).subarray(count), c);
    return out;
}

/** True when `trimmed` from the start is `whole`, sample for sample. */
export function sameFromStart(whole, patched, count) {
    const a = whole.getChannelData(0);
    const b = patched.getChannelData(0);
    if (b.length - count < a.length * 0.9) return false;
    const n = Math.min(a.length, b.length - count);
    for (let i = 0; i < n; i++) if (Math.abs(a[i] - b[i + count]) > 1e-4) return false;
    return true;
}

let check = null; // whether cutting the priming off gives this device's decoder's own result, found once

export function cuttingMatches(decode) {
    check ||= (async () => {
        const clip = Uint8Array.from(atob(PRIMING_CLIP), (c) => c.charCodeAt(0)).buffer;
        const info = readAac(clip);
        const patched = await decode(withoutPriming(clip, info), PRIMING_CLIP_RATE);
        const whole = await decode(clip, PRIMING_CLIP_RATE);
        return sameFromStart(whole, patched, info.priming);
    })().catch(() => { check = null; return false; });
    return check;
}

/**
 * Decodes `data` (kept intact) at `rate`, or at another rate where this device would be slow at that one.
 * `decode(bytes, rate)` is `decodeAudioData` on a context of that rate; it may take the bytes it is given.
 */
export async function decodeAvoidingSlowAac(data, rate, decode, { apple = isAppleWebKit(), create, matches = cuttingMatches } = {}) {
    const info = apple ? readAac(data) : null;
    if (!info || info.rate !== rate || info.priming === 0) return decode(data.slice(0), rate);
    if (info.elst && await matches(decode)) {
        return dropStart(await decode(withoutPriming(data, info), rate), info.priming, create);
    }
    return decode(data.slice(0), rate === 48000 ? 44100 : 48000);
}
