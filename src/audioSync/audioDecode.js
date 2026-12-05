// audioDecode.js
// Every decode of a whole audio file goes through here, one at a time, since a decoded song is hundreds of MB. Where
// Apple's AAC decoder would be very slow, aacPriming.js goes round it. A decode that still does not finish in time is
// given up, and so are the ones already waiting, so that a set of stems falls back to streaming at once. Its thread
// cannot be stopped, so the decoder contexts are dropped too: a context decodes on a thread of its own.

import { decodeAvoidingSlowAac } from './aacPriming.js';

export const DECODE_TIMEOUT_MS = 120000;

export class DecodeTimeoutError extends Error {
    constructor() {
        super('The audio took too long to decode');
        this.name = 'DecodeTimeoutError';
    }
}

let chain = Promise.resolve();
let timeouts = 0; // a decode waiting when one times out is given up with it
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
 * `context` sets the sample rate wanted (the buffer's can differ, see aacPriming.js), and decodes itself where there
 * is no OfflineAudioContext (tests).
 */
export function decodeAudio(data, { context = null, wanted = null, timeoutMs = DECODE_TIMEOUT_MS } = {}) {
    const before = timeouts;
    const job = async () => {
        if (timeouts !== before) throw new DecodeTimeoutError();
        if (wanted && !wanted()) return null;
        const decode = (bytes, rate) => {
            const decoder = decoderFor(rate) || context;
            if (!decoder) throw new Error('This device cannot decode audio');
            return decoder.decodeAudioData(bytes);
        };
        try {
            // decodeAudioData detaches the bytes it is given, so each decode is handed a copy and the file is kept
            return await withTimeout(decodeAvoidingSlowAac(data, context?.sampleRate || 44100, decode), timeoutMs);
        } catch (e) {
            if (e instanceof DecodeTimeoutError) {
                timeouts++;
                decoders.clear();
            }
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
