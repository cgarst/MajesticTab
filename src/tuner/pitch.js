// pitch.js
// Pitch detection and steadying for the tuner. Pure functions, no DOM (tests/tunerPitch.test.mjs).
//
// detectPitch is the McLeod Pitch Method (McLeod and Wyvill, "A smarter way to find pitch"), written after the
// implementation in pitchy by Ian Johnson (github.com/ianprime0509/pitchy, 0BSD). Taken: the normalised square
// difference function, the choice of the first key maximum near the highest one, and its clarity value. Left out: the
// FFT autocorrelation (the lag range here is short enough to sum directly) and pitchy's API.

const MIN_HZ = 25;          // below the B0 of a five-string bass
const MAX_HZ = 2000;
const MIN_RMS = 0.002;      // about -54 dB: an unamplified electric guitar with automatic gain off is quiet
const MIN_CLARITY = 0.8;
const PEAK_RATIO = 0.9;

export function detectPitch(buf, sampleRate) {
    const size = buf.length;
    let energy = 0;
    for (let i = 0; i < size; i++) energy += buf[i] * buf[i];
    const rms = Math.sqrt(energy / size);
    const none = { freq: -1, clarity: 0, rms };
    if (rms < MIN_RMS) return none;

    const maxLag = Math.min(size >> 1, Math.ceil(sampleRate / MIN_HZ) + 2);
    const nsdf = new Float32Array(maxLag);
    let norm = 2 * energy;
    for (let lag = 0; lag < maxLag; lag++) {
        let acf = 0;
        for (let i = 0; i < size - lag; i++) acf += buf[i] * buf[i + lag];
        nsdf[lag] = norm > 0 ? (2 * acf) / norm : 0;
        const head = buf[lag], tail = buf[size - 1 - lag];
        norm -= head * head + tail * tail;
    }

    // The highest point of each positive stretch after the one at lag 0
    const peaks = [];
    let lag = 1;
    while (lag < maxLag - 1 && nsdf[lag] > 0) lag++;
    let best = -1;
    for (; lag < maxLag - 1; lag++) {
        if (nsdf[lag] <= 0) {
            if (best > 0) peaks.push(best);
            best = -1;
        } else if (nsdf[lag] > nsdf[lag - 1] && nsdf[lag] >= nsdf[lag + 1] && (best < 0 || nsdf[lag] > nsdf[best])) {
            best = lag;
        }
    }
    if (best > 0) peaks.push(best);
    if (!peaks.length) return none;

    const highest = Math.max(...peaks.map(p => nsdf[p]));
    const peak = peaks.find(p => nsdf[p] >= PEAK_RATIO * highest);
    const left = nsdf[peak - 1], mid = nsdf[peak], right = nsdf[peak + 1];
    const curve = (left + right - 2 * mid) / 2;
    const slope = (right - left) / 2;
    const offset = curve ? -slope / (2 * curve) : 0;
    const clarity = Math.min(mid - (curve ? (slope * slope) / (4 * curve) : 0), 1);
    const freq = sampleRate / (peak + offset);
    if (clarity < MIN_CLARITY || freq < MIN_HZ || freq > MAX_HZ) return { freq: -1, clarity, rms };
    return { freq, clarity, rms };
}

const HISTORY = 7;
const JUMP = 0.7;           // semitones: further than this from the readings so far is a new note, once repeated
const HOLD_MS = 2000;

const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * Steadies readings given as fractional MIDI numbers: the median of the last few, a lone outlier ignored, and the last
 * value held for a while after the sound fades. push(null) is a frame without a pitch; null back means nothing to show.
 */
export function createPitchTracker() {
    let history = [];
    let pending = null;
    let heardAt = 0;

    return {
        reset() { history = []; pending = null; },
        push(midi, now) {
            if (midi === null) {
                pending = null;
                if (now - heardAt > HOLD_MS) history = [];
            } else if (history.length && Math.abs(midi - median(history)) > JUMP) {
                if (pending !== null && Math.abs(midi - pending) <= JUMP) {
                    history = [pending, midi];
                    pending = null;
                    heardAt = now;
                } else {
                    pending = midi;
                }
            } else {
                pending = null;
                history.push(midi);
                if (history.length > HISTORY) history.shift();
                heardAt = now;
            }
            return history.length ? median(history) : null;
        }
    };
}

const STRING_REACH = 1.5;   // semitones either side of a string that still count as that string
const NOTE_HOLD = 0.6;      // the shown note stays until the pitch is this far from it

/**
 * The note to tune towards: the nearest string of the tuning when the pitch is close to one, so a string a semitone flat
 * reads as that string rather than as the note below; otherwise the nearest semitone.
 */
export function pickTarget(midi, strings = [], previous = null) {
    let stringIndex = -1;
    strings.forEach((s, i) => {
        const distance = Math.abs(midi - s);
        if (distance <= STRING_REACH && (stringIndex < 0 || distance < Math.abs(midi - strings[stringIndex]))) stringIndex = i;
    });
    let note;
    if (stringIndex >= 0) note = strings[stringIndex];
    else note = previous !== null && Math.abs(midi - previous) < NOTE_HOLD ? previous : Math.round(midi);
    return { note, cents: Math.round((midi - note) * 100), stringIndex };
}
