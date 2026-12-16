// alignFeatures.js
// What automatic mapping compares: for every 20 ms step, which pitch classes sound (chroma) and how much something
// starts there (onset strength, over the whole spectrum and in its lowest and highest bands). One side is measured from the recording, the other is worked out from the score's
// notes; no reference audio is rendered. Pure (no DOM or AlphaTab access), unit tested in
// tests/audioSync/align.test.mjs.

export const HOP_MS = 20;
export const SAMPLE_RATE = 22050;

const CHROMA_WINDOW = 4096;
const PEAK_FLOOR = 0.02;       // of the window's loudest: quieter peaks are noise
const FLUX_WINDOW = 1024;
const LOW_BAND_HZ = 150;       // kick and bass
const HIGH_BAND_HZ = 5000;     // cymbals
const KICKS = new Set([35, 36]);
const CYMBALS = new Set([42, 44, 46, 49, 51, 52, 53, 54, 55, 57, 59]);    // General MIDI percussion keys
const MIN_HZ = 55;
const MAX_HZ = 2000;
const SILENT_SHARE = 0.01;      // of the median loudness: quieter than this has no pitch
const FLAT = 1 / Math.sqrt(12);
const MIN_REST_MS = 1000;       // a shorter gap between notes is part of the rhythm

/** In-place radix-2 FFT of a real signal held in `re` (with `im` zeroed). */
function createFft(size) {
    const cos = new Float64Array(size / 2);
    const sin = new Float64Array(size / 2);
    for (let i = 0; i < size / 2; i++) {
        cos[i] = Math.cos(2 * Math.PI * i / size);
        sin[i] = -Math.sin(2 * Math.PI * i / size);
    }
    const reverse = new Uint32Array(size);
    for (let i = 1, j = 0; i < size; i++) {
        let bit = size >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j |= bit;
        reverse[i] = j;
    }
    return (re, im) => {
        for (let i = 0; i < size; i++) {
            const j = reverse[i];
            if (i < j) {
                const r = re[i]; re[i] = re[j]; re[j] = r;
                const m = im[i]; im[i] = im[j]; im[j] = m;
            }
        }
        for (let len = 2; len <= size; len <<= 1) {
            const step = size / len;
            for (let start = 0; start < size; start += len) {
                for (let k = 0; k < len / 2; k++) {
                    const a = start + k;
                    const b = a + len / 2;
                    const wr = cos[k * step];
                    const wi = sin[k * step];
                    const tr = re[b] * wr - im[b] * wi;
                    const ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr; im[b] = im[a] - ti;
                    re[a] += tr; im[a] += ti;
                }
            }
        }
    };
}

const hann = (size) => Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));

/** Runs `visit(frame, magnitudes)` for a window centred on every step. */
function spectra(samples, sampleRate, size, frames, visit) {
    const fft = createFft(size);
    const window = hann(size);
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    const mags = new Float64Array(size / 2);
    const hop = sampleRate * HOP_MS / 1000;
    for (let f = 0; f < frames; f++) {
        const start = Math.round(f * hop) - size / 2;
        for (let i = 0; i < size; i++) {
            const s = start + i;
            re[i] = s >= 0 && s < samples.length ? samples[s] * window[i] : 0;
            im[i] = 0;
        }
        fft(re, im);
        for (let b = 0; b < size / 2; b++) mags[b] = Math.hypot(re[b], im[b]);
        visit(f, mags);
    }
}

/** Scales the 12 values at `offset` to unit length; with nothing in them they become flat (no pitch). */
export function normalizeChroma(chroma, offset) {
    let sum = 0;
    for (let c = 0; c < 12; c++) sum += chroma[offset + c] * chroma[offset + c];
    if (!(sum > 1e-12)) {
        for (let c = 0; c < 12; c++) chroma[offset + c] = FLAT;
        return;
    }
    const norm = Math.sqrt(sum);
    for (let c = 0; c < 12; c++) chroma[offset + c] /= norm;
}

const percentile = (values, share) => {
    const sorted = Float64Array.from(values).sort();
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] : 0;
};

/** How far each rise stands above the rises around it (half a second either side), scaled to 0..1. */
function standingOut(flux) {
    const frames = flux.length;
    const running = new Float64Array(frames + 1);
    for (let f = 0; f < frames; f++) running[f + 1] = running[f] + flux[f];
    const above = new Float64Array(frames);
    for (let f = 0; f < frames; f++) {
        const a = Math.max(0, f - 25);
        const b = Math.min(frames, f + 26);
        above[f] = Math.max(0, flux[f] - (running[b] - running[a]) / (b - a));
    }
    const top = percentile(above, 0.98) || 1;
    return Float32Array.from(above, (v) => Math.min(1, v / top));
}

/** Adds a start at step `f`, spread a little onto the steps either side. */
function strike(strengths, f, weight) {
    strengths[f] = Math.min(1, strengths[f] + weight);
    if (f > 0) strengths[f - 1] = Math.min(1, strengths[f - 1] + weight * 0.4);
    if (f + 1 < strengths.length) strengths[f + 1] = Math.min(1, strengths[f + 1] + weight * 0.4);
}

/**
 * @param {Float32Array} samples mono audio
 * @param {number} sampleRate
 * @param {(share: number) => void} [onProgress]
 * @returns {{ frames: number, chroma: Float32Array, onset: Float32Array, low: Float32Array, high: Float32Array,
 *   tuning: number }} `chroma` is 12 values a frame, unit length; the onset strengths are 0 to 1; `tuning` is how far the
 *   recording is from concert pitch, in semitones
 */
export function audioFeatures(samples, sampleRate, onProgress) {
    const frames = Math.max(0, Math.floor(samples.length * 1000 / sampleRate / HOP_MS));
    const chroma = new Float32Array(frames * 12);
    const loud = new Float64Array(frames);

    // Pitches are read from the peaks of the spectrum, each at its interpolated frequency. A recording tuned between
    // two semitones (or sped up) is measured first, over all its peaks, and read from its own tuning.
    const low = Math.max(2, Math.floor(MIN_HZ * CHROMA_WINDOW / sampleRate));
    const high = Math.min(CHROMA_WINDOW / 2 - 2, Math.ceil(MAX_HZ * CHROMA_WINDOW / sampleRate));
    const peaks = [];       // frame, pitch and weight in turn
    let cos = 0;
    let sin = 0;
    spectra(samples, sampleRate, CHROMA_WINDOW, frames, (f, mags) => {
        let energy = 0;
        let top = 0;
        for (let b = low; b <= high; b++) {
            energy += mags[b] * mags[b];
            if (mags[b] > top) top = mags[b];
        }
        loud[f] = Math.sqrt(energy);
        for (let b = low; b <= high; b++) {
            const m = mags[b];
            if (!(m > mags[b - 1] && m >= mags[b + 1] && m > top * PEAK_FLOOR)) continue;
            const l = Math.log(mags[b - 1] + 1e-9);
            const c = Math.log(m + 1e-9);
            const r = Math.log(mags[b + 1] + 1e-9);
            const between = 0.5 * (l - r) / (l - 2 * c + r || 1);
            const pitch = 69 + 12 * Math.log2((b + between) * sampleRate / CHROMA_WINDOW / 440);
            const weight = Math.sqrt(m);
            peaks.push(f, pitch, weight);
            cos += weight * Math.cos(2 * Math.PI * pitch);
            sin += weight * Math.sin(2 * Math.PI * pitch);
        }
        if (onProgress && f % 500 === 0) onProgress(0.6 * f / frames);
    });
    const tuning = Math.atan2(sin, cos) / (2 * Math.PI);     // in semitones, -0.5 to 0.5
    const sums = new Float64Array(frames * 12);
    for (let i = 0; i < peaks.length; i += 3) {
        const pitch = peaks[i + 1] - tuning;
        const nearest = Math.round(pitch);
        // A peak between two semitones counts for little
        sums[peaks[i] * 12 + ((nearest % 12) + 12) % 12] += peaks[i + 2] * Math.cos(Math.PI * (pitch - nearest)) ** 2;
    }
    for (let f = 0; f < frames; f++) {
        // What all twelve classes share is noise and drums, not harmony
        let floor = Infinity;
        for (let c = 0; c < 12; c++) floor = Math.min(floor, sums[f * 12 + c]);
        for (let c = 0; c < 12; c++) chroma[f * 12 + c] = sums[f * 12 + c] - floor;
    }
    const quiet = percentile(loud, 0.5) * SILENT_SHARE;
    for (let f = 0; f < frames; f++) {
        if (loud[f] <= quiet) chroma.fill(0, f * 12, f * 12 + 12);
        normalizeChroma(chroma, f * 12);
    }

    // Onset strength: how much the spectrum rose since the step before, above the local average of such rises
    const flux = new Float64Array(frames);
    const lowFlux = new Float64Array(frames);
    const highFlux = new Float64Array(frames);
    const lowTop = Math.ceil(LOW_BAND_HZ * FLUX_WINDOW / sampleRate);
    const highBottom = Math.floor(HIGH_BAND_HZ * FLUX_WINDOW / sampleRate);
    let previous = new Float64Array(FLUX_WINDOW / 2);
    let current = new Float64Array(FLUX_WINDOW / 2);
    spectra(samples, sampleRate, FLUX_WINDOW, frames, (f, mags) => {
        let sum = 0;
        for (let b = 0; b < mags.length; b++) {
            current[b] = Math.log1p(100 * mags[b]);
            if (!f || !(current[b] > previous[b])) continue;
            const rise = current[b] - previous[b];
            sum += rise;
            if (b >= 1 && b <= lowTop) lowFlux[f] += rise;
            if (b >= highBottom) highFlux[f] += rise;
        }
        flux[f] = sum;
        [previous, current] = [current, previous];
        if (onProgress && f % 500 === 0) onProgress(0.6 + 0.4 * f / frames);
    });
    return { frames, chroma, onset: standingOut(flux), low: standingOut(lowFlux), high: standingOut(highFlux), tuning };
}

/** How loud a note still is `ms` after it started: plucked strings and keys die away. */
const decay = (ms) => 0.3 + 0.7 * Math.exp(-ms / 600);

/** 1 for every step inside a rest of at least MIN_REST_MS, where the score says nothing about what sounds. */
function longRests(notes, frames) {
    const rest = new Uint8Array(frames);
    const min = Math.round(MIN_REST_MS / HOP_MS);
    let from = 0;
    // A start is spread onto the step before it (`strike`), so a rest ends two steps early
    const close = (to) => { if (to - from >= min) rest.fill(1, from, to); };
    for (const note of [...notes].sort((a, b) => a.startMs - b.startMs)) {
        close(Math.min(frames, Math.round(note.startMs / HOP_MS) - 2));
        from = Math.max(from, Math.round(note.endMs / HOP_MS));
    }
    close(frames);
    return rest;
}

/**
 * The same features, worked out from the score.
 * @param {Array<{ startMs: number, endMs: number, key: number, velocity: number, drum: boolean }>} notes
 * @param {number} totalMs length of the score
 * @returns the same as `audioFeatures` (without `tuning`), and `rest`: 1 for every step inside a long rest
 */
export function scoreFeatures(notes, totalMs) {
    const frames = Math.max(0, Math.ceil(totalMs / HOP_MS));
    const chroma = new Float32Array(frames * 12);
    const onset = new Float32Array(frames);
    const low = new Float32Array(frames);
    const high = new Float32Array(frames);
    for (const note of notes) {
        const first = Math.max(0, Math.round(note.startMs / HOP_MS));
        if (first >= frames) continue;
        const weight = note.drum ? 1 : 0.4 + 0.6 * note.velocity;
        strike(onset, first, weight);
        if (note.drum) {
            if (KICKS.has(note.key)) strike(low, first, 1);
            if (CYMBALS.has(note.key)) strike(high, first, 1);
            continue;
        }
        if (note.key < 48) strike(low, first, 0.6);
        const last = Math.min(frames, Math.max(first + 1, Math.round(note.endMs / HOP_MS)));
        const pc = ((note.key % 12) + 12) % 12;
        for (let f = first; f < last; f++) {
            const level = weight * decay((f - first) * HOP_MS);
            chroma[f * 12 + pc] += level;
            // The third and fifth harmonics are other pitch classes, a fifth and a major third up
            chroma[f * 12 + (pc + 7) % 12] += level * 0.2;
            chroma[f * 12 + (pc + 4) % 12] += level * 0.08;
        }
    }
    for (let f = 0; f < frames; f++) normalizeChroma(chroma, f * 12);
    return { frames, chroma, onset, low, high, rest: longRests(notes, frames) };
}
