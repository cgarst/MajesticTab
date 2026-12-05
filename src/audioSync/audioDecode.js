// audioDecode.js
// Every decode of a whole audio file goes through here, one at a time. A decoded song is hundreds of MB, and WebKit's
// AAC decoder has been seen to spin forever while several large files were decoding. A decode that does not finish in
// time is given up, so the ones behind it still run. Its thread cannot be stopped, so the decoder context it was
// running on is dropped with it: a context decodes on a thread of its own, and a stuck one would hold up the next file.

export const DECODE_TIMEOUT_MS = 30000;

export class DecodeTimeoutError extends Error {
    constructor() {
        super('The audio took too long to decode');
        this.name = 'DecodeTimeoutError';
    }
}

let chain = Promise.resolve();
const decoders = new Map(); // sample rate -> the context that decodes at that rate

function decoderFor(sampleRate) {
    const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!Offline) return null;
    if (!decoders.has(sampleRate)) decoders.set(sampleRate, new Offline(2, 1, sampleRate));
    return decoders.get(sampleRate);
}

function withTimeout(promise, ms) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new DecodeTimeoutError()), ms); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Decodes `data` (kept intact) when its turn comes. Resolves with the AudioBuffer, or null when `wanted()` says by
 * then that nobody needs it. Rejects as `decodeAudioData` does, or with DecodeTimeoutError.
 * `context` sets the sample rate, and decodes itself where there is no OfflineAudioContext (tests).
 */
export function decodeAudio(data, { context = null, wanted = null, timeoutMs = DECODE_TIMEOUT_MS } = {}) {
    const job = async () => {
        if (wanted && !wanted()) return null;
        const rate = context?.sampleRate || 44100;
        const decoder = decoderFor(rate) || context;
        if (!decoder) throw new Error('This device cannot decode audio');
        try {
            // decodeAudioData detaches the bytes it is given, so hand it a copy and keep the file
            return await withTimeout(decoder.decodeAudioData(data.slice(0)), timeoutMs);
        } catch (e) {
            if (e instanceof DecodeTimeoutError) decoders.delete(rate);
            throw e;
        }
    };
    const result = chain.then(job);
    chain = result.catch(() => {});
    return result;
}

// The samples that players hold now, so that a waveform asked for meanwhile does not decode the file a second time
const held = new Map(); // audio id -> AudioBuffer

export function holdBuffer(id, buffer) { if (id) held.set(id, buffer); }
export function releaseBuffer(id, buffer) { if (buffer && held.get(id) === buffer) held.delete(id); }
export function heldBuffer(id) { return held.get(id) || null; }
