// audioDuration.js
// The length of an audio file as its header gives it, read by an audio element. Nothing is decoded.

import { boxes, child, timescaleOf } from './aacPriming.js';

const TIMEOUT_MS = 10000;

/** The length a fragmented MP4 states for itself (as downloaded audio often is), else null. */
export function fragmentedDurationMs(data) {
    try {
        const u8 = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
        const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        let moov = null;
        for (const box of boxes(view, u8, 0, u8.length)) if (box.type === 'moov') { moov = box; break; }
        if (!moov || !child(view, u8, moov, 'mvex')) return null;
        const mvhd = child(view, u8, moov, 'mvhd');
        const ticks = u8[mvhd.body] === 1 ? Number(view.getBigUint64(mvhd.body + 24)) : view.getUint32(mvhd.body + 16);
        const ms = Math.round(ticks * 1000 / timescaleOf(view, u8, mvhd));
        return Number.isFinite(ms) && ms > 0 ? ms : null;
    } catch {
        return null;
    }
}

// Apple's audio element counts such a file twice when its header states the whole length: the header is right then
const measured = (seconds, data) => {
    if (!Number.isFinite(seconds)) return null;
    const ms = Math.round(seconds * 1000);
    const stated = fragmentedDurationMs(data);
    return stated && Math.abs(ms - 2 * stated) < 1000 ? stated : ms;
};

/**
 * Resolves with `{ durationMs }` (null when the webview does not say in time), or with null when it cannot play the file.
 */
export function readAudioDuration(data, type = 'audio/mpeg') {
    if (typeof Audio !== 'function') return Promise.resolve({ durationMs: null });
    return new Promise((resolve) => {
        const url = URL.createObjectURL(new Blob([data], { type: type || 'audio/mpeg' }));
        const audio = new Audio();
        let timer = null;
        const done = (result) => {
            clearTimeout(timer);
            audio.onloadedmetadata = audio.onerror = null;
            audio.removeAttribute('src');
            URL.revokeObjectURL(url);
            resolve(result);
        };
        audio.preload = 'metadata';
        audio.onloadedmetadata = () => done({ durationMs: measured(audio.duration, data) });
        audio.onerror = () => done(null);
        timer = setTimeout(() => done({ durationMs: null }), TIMEOUT_MS);
        audio.src = url;
    });
}
