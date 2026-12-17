// align.js
// Automatic mapping of a score to a recording: dynamic time warping between the features of the two (alignFeatures.js),
// first coarsely over the whole of both, then finely in a narrow band around that path. Every played bar then gets a
// point, moved onto the sounds heard around it. Pure (no DOM or AlphaTab access): it runs in align.worker.js and is
// unit tested in tests/audioSync/align.test.mjs.
//
// Each score step is charged exactly once, so paths that start and end at different places in the recording compare
// directly: an intro, a count-in or a tail costs nothing. Leaving out the start or end of the score (a fade-out) is
// charged per step. A step takes one score step to one or two audio steps, or two score steps to one, so the
// recording runs between half and twice the written tempo.

import { HOP_MS, audioFeatures, scoreFeatures, normalizeChroma } from './alignFeatures.js';
import { computeOnsets, nearestOnset } from './onsets.js';
import { resolvePoints } from './pointCheck.js';
import { doubtOf, DOUBT_AT } from './mapConfidence.js';
import { hasOrderProblems } from './syncMap.js';

const COARSE = 10;
const MAX_COARSE_CELLS = 8e6;
const BAND_MS = 1500;
const CHROMA_WEIGHT = 0.7;
const ONSET_WEIGHT = 0.3;
const BAND_WEIGHT = 0.25;             // each of the low and high bands' onsets
// A recording keeps close to a steady tempo: a step that leaves the diagonal costs this share of a chance pairing
const BEND_SHARE = 1;
// A long rest costs this share of a chance pairing whatever sounds there: a score of a few parts rests while the rest of
// the band plays, and comparing that with the audio would make leaving out the remainder of the score look cheaper
const REST_SHARE = 0.8;
const UNSHIFTED_ADVANTAGE = 0.97;     // another key must be clearly better than the written one
// Lengths further apart than this are named when a run is refused: less is an intro, a tail or a slightly other tempo
const LENGTH_GAP = 0.1;

const FIT_WINDOW_MS = 500;            // the path around a bar start that its time is read from
const NEAR_MS = 1500;                 // score onsets this close to a bar start say how far its point is off
const MATCH_MS = 70;
const TAIL_SPAN = 1500;               // the path this far back (30 s) gives the speed a tail goes on at
const SNAP_MS = 40;

// A run is refused when its path costs this much of what random pairings cost, when this many of its bars sit badly,
// or when it places too few: the recording is not this score. Measured on right and wrong pairings of recordings and
// scores (support/tools/autosync-eval.mjs measures the right ones).
export const REJECT_QUALITY = 0.8;
// Up to here a run that places every bar is kept for the person to check: the score alone cannot tell such a recording
// from a wrong one (percussive playing matches the written pitches only weakly)
export const REVIEW_QUALITY = 0.85;
export const REJECT_ODD_SHARE = 0.35;
const MIN_PLACED_SHARE = 0.8;
const MIN_ANCHORED_SHARE = 0.5;       // the person's own points say it is the right recording
const ODD_QUALITY = 0.9;              // a bar sits badly when it fits this poorly
const ODD_TEMPO = 0.3;                // or when its tempo jumps this far from that of the bars around it
// How far from a bar's start another path has to pass to count as a different place for it, in audio steps
const MARGINS = { margin80: 4, margin240: 12, margin600: 30 };

export class AlignError extends Error {
    constructor(code, message, detail) {
        super(message);
        this.name = 'AlignError';
        this.code = code;
        /** What is wrong, for the person, when more is known than the code says. */
        this.detail = detail;
    }
}

const clock = (ms) => {
    const s = Math.round(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Says how far apart the two lengths are, or nothing when they are close. The lengths come first: lists cut the end off. */
function lengthDetail(tabMs, recordingMs) {
    if (Math.abs(tabMs - recordingMs) <= recordingMs * LENGTH_GAP) return undefined;
    const check = tabMs < recordingMs
        ? 'The tab may be incomplete or a different version.'
        : 'Check the tab’s repeats and tempo, and the recording’s version.';
    return `The tab is ${clock(tabMs)} and the recording is ${clock(recordingMs)}. ${check}`;
}

/** `score`'s chroma moved up `shift` semitones. */
function transposed(score, shift) {
    if (!shift) return score;
    const chroma = new Float32Array(score.chroma.length);
    for (let f = 0; f < score.frames; f++) {
        for (let c = 0; c < 12; c++) chroma[f * 12 + (c + shift) % 12] = score.chroma[f * 12 + c];
    }
    return { ...score, chroma };
}

function coarsen(features, factor) {
    const frames = Math.ceil(features.frames / factor);
    const chroma = new Float32Array(frames * 12);
    const onset = new Float32Array(frames);
    const low = new Float32Array(frames);
    const high = new Float32Array(frames);
    // A coarse step is a rest only when all of it is
    const rest = features.rest && new Uint8Array(frames).fill(1);
    for (let f = 0; f < features.frames; f++) {
        const to = Math.floor(f / factor);
        if (rest && !features.rest[f]) rest[to] = 0;
        for (let c = 0; c < 12; c++) chroma[to * 12 + c] += features.chroma[f * 12 + c];
        onset[to] += features.onset[f] / factor;
        low[to] += features.low[f] / factor;
        high[to] += features.high[f] / factor;
    }
    for (let f = 0; f < frames; f++) normalizeChroma(chroma, f * 12);
    return { frames, chroma, onset, low, high, rest };
}

function cellCost(score, audio, i, j) {
    if (score.restCost !== undefined && score.rest[i]) return score.restCost;
    let dot = 0;
    const s = i * 12;
    const a = j * 12;
    for (let c = 0; c < 12; c++) dot += score.chroma[s + c] * audio.chroma[a + c];
    return CHROMA_WEIGHT * (1 - dot) + ONSET_WEIGHT * Math.abs(score.onset[i] - audio.onset[j])
        + BAND_WEIGHT * (Math.abs(score.low[i] - audio.low[j]) + Math.abs(score.high[i] - audio.high[j]));
}

/** What a score step that is not a rest costs against audio steps taken from all over the recording. */
function chanceCost(score, audio) {
    let sum = 0;
    let n = 0;
    const stride = Math.max(1, Math.floor(score.frames / 400));
    for (let i = 0; i < score.frames; i += stride) {
        if (score.rest?.[i]) continue;
        for (let k = 1; k <= 12; k++) {
            sum += cellCost(score, audio, i, Math.floor(((i * 7919 + k * audio.frames / 12.7) % audio.frames)));
            n++;
        }
    }
    return n ? sum / n : 1;
}

/**
 * @param {object} score features
 * @param {object} audio features
 * @param {object} opts
 * @param {Int32Array} opts.lo first audio step allowed for each score step
 * @param {Int32Array} opts.hi one past the last
 * @param {number} opts.skipCost charged for each score step left out at either end
 * @param {number} opts.bend charged for each audio or score step a path gains on the diagonal
 * @param {number} [opts.lastStart] latest score step a path may begin at
 * @param {number} [opts.firstEnd] earliest score step a path may end at
 * @returns {{ total: number, path: Float64Array, cost: Float64Array, first: number, last: number }|null} `path[i]` is
 *   the audio step of score step i, for i from `first` to `last`
 */
function warp(score, audio, { lo, hi, skipCost, bend, lastStart = Infinity, firstEnd = 0 }) {
    const rows = score.frames;
    const offset = new Float64Array(rows + 1);
    for (let i = 0; i < rows; i++) offset[i + 1] = offset[i] + Math.max(0, hi[i] - lo[i]);
    const cells = offset[rows];
    if (!cells) return null;
    const total = new Float64Array(cells).fill(Infinity);
    const from = new Uint8Array(cells);
    const local = new Float32Array(cells);
    const inBand = (i, j) => i >= 0 && j >= lo[i] && j < hi[i];
    const at = (i, j) => offset[i] + j - lo[i];

    let best = Infinity;
    let bestRow = -1;
    let bestCol = -1;
    for (let i = 0; i < rows; i++) {
        for (let j = lo[i]; j < hi[i]; j++) {
            const k = at(i, j);
            const c = cellCost(score, audio, i, j);
            local[k] = c;
            let value = i <= lastStart ? c + skipCost * i : Infinity;
            let step = 0;
            if (inBand(i - 1, j - 1)) {
                const v = total[at(i - 1, j - 1)] + c;
                if (v < value) { value = v; step = 1; }
            }
            if (inBand(i - 1, j - 2) && j - 1 >= lo[i]) {
                const v = total[at(i - 1, j - 2)] + (local[k - 1] + c) / 2 + bend;
                if (v < value) { value = v; step = 2; }
            }
            if (inBand(i - 2, j - 1) && inBand(i - 1, j)) {
                const v = total[at(i - 2, j - 1)] + local[at(i - 1, j)] + c + 2 * bend;
                if (v < value) { value = v; step = 3; }
            }
            total[k] = value;
            from[k] = step;
            if (i >= firstEnd) {
                const whole = value + skipCost * (rows - 1 - i);
                if (whole < best) { best = whole; bestRow = i; bestCol = j; }
            }
        }
    }
    if (bestRow < 0) return null;

    const path = new Float64Array(rows).fill(NaN);
    const cost = new Float64Array(rows).fill(NaN);
    let i = bestRow;
    let j = bestCol;
    for (;;) {
        const k = at(i, j);
        path[i] = j;
        cost[i] = local[k];
        const step = from[k];
        if (step === 1) { i -= 1; j -= 1; }
        else if (step === 2) { i -= 1; j -= 2; }
        else if (step === 3) {
            path[i - 1] = j - 0.5;
            cost[i - 1] = local[at(i - 1, j)];
            i -= 2; j -= 1;
        } else break;
    }
    return { total: best, path, cost, first: i, last: bestRow, forward: total, offset };
}

/** The cost of finishing a path from every cell, not counting the cell itself: `warp` run the other way. */
function remaining(score, audio, { lo, hi, skipCost, bend, firstEnd = 0 }, offset) {
    const rows = score.frames;
    const left = new Float64Array(offset[rows]).fill(Infinity);
    const inBand = (i, j) => i < rows && j >= lo[i] && j < hi[i];
    const at = (i, j) => offset[i] + j - lo[i];
    for (let i = rows - 1; i >= 0; i--) {
        for (let j = hi[i] - 1; j >= lo[i]; j--) {
            let value = i >= firstEnd ? skipCost * (rows - 1 - i) : Infinity;
            if (inBand(i + 1, j + 1)) value = Math.min(value, left[at(i + 1, j + 1)] + cellCost(score, audio, i + 1, j + 1));
            if (inBand(i + 1, j + 2) && inBand(i + 1, j + 1)) {
                value = Math.min(value, left[at(i + 1, j + 2)] + (cellCost(score, audio, i + 1, j + 1) + cellCost(score, audio, i + 1, j + 2)) / 2 + bend);
            }
            if (inBand(i + 2, j + 1) && inBand(i + 1, j)) {
                value = Math.min(value, left[at(i + 2, j + 1)] + cellCost(score, audio, i + 1, j) + cellCost(score, audio, i + 2, j + 1) + 2 * bend);
            }
            left[at(i, j)] = value;
        }
    }
    return left;
}

/** Narrows the band to the anchors' places. `anchors` are `{ row, col }`. */
function pin(lo, hi, anchors, slack) {
    for (const { row, col } of anchors) {
        if (row < 0 || row >= lo.length) continue;
        lo[row] = Math.max(lo[row], col - slack);
        hi[row] = Math.min(hi[row], col + slack + 1);
    }
}

const pathLimits = (anchors) => (anchors.length
    ? { lastStart: Math.min(...anchors.map((a) => a.row)), firstEnd: Math.max(...anchors.map((a) => a.row)) }
    : {});

/**
 * The path between the two sets of features, over the whole of both: which transposition fits, and the audio step of
 * every score step.
 */
export function alignFeatureSets(score, audio, anchors = [], onProgress) {
    const factor = Math.max(COARSE, Math.ceil(Math.sqrt(score.frames * audio.frames / MAX_COARSE_CELLS)));
    const coarseAudio = coarsen(audio, factor);
    const coarseAnchors = anchors.map((a) => ({ row: Math.floor(a.scoreMs / HOP_MS / factor), col: Math.floor(a.timeMs / HOP_MS / factor) }));

    let best = null;
    for (let shift = 0; shift < 12; shift++) {
        const coarseScore = coarsen(transposed(score, shift), factor);
        const chance = chanceCost(coarseScore, coarseAudio);
        coarseScore.restCost = chance * REST_SHARE;
        const lo = new Int32Array(coarseScore.frames);
        const hi = new Int32Array(coarseScore.frames).fill(coarseAudio.frames);
        pin(lo, hi, coarseAnchors, 1);
        const found = warp(coarseScore, coarseAudio, { lo, hi, skipCost: chance, bend: chance * BEND_SHARE, ...pathLimits(coarseAnchors) });
        onProgress?.((shift + 1) / 12 * 0.6);
        if (!found) continue;
        const weighed = found.total * (shift ? 1 : UNSHIFTED_ADVANTAGE);
        if (!best || weighed < best.weighed) best = { ...found, forward: null, weighed, shift };
    }
    if (!best) throw new AlignError('no-path', 'No way through the recording passes the points already placed');

    const fineScore = { ...transposed(score, best.shift) };
    const lo = new Int32Array(score.frames);
    const hi = new Int32Array(score.frames);
    const radius = Math.max(Math.round(BAND_MS / HOP_MS), factor * 3);
    const centre = (row) => {
        // The coarse path at this fine row, carried on at the written tempo past its ends
        const c = (row + 0.5) / factor - 0.5;
        if (c <= best.first) return (best.path[best.first] + 0.5) * factor + (row - (best.first + 0.5) * factor);
        if (c >= best.last) return (best.path[best.last] + 0.5) * factor + (row - (best.last + 0.5) * factor);
        const i = Math.floor(c);
        return (best.path[i] + (best.path[i + 1] - best.path[i]) * (c - i) + 0.5) * factor;
    };
    for (let i = 0; i < score.frames; i++) {
        const mid = Math.round(centre(i));
        lo[i] = Math.min(audio.frames, Math.max(0, mid - radius));
        hi[i] = Math.max(0, Math.min(audio.frames, mid + radius + 1));
    }
    const fineAnchors = anchors.map((a) => ({ row: Math.min(score.frames - 1, Math.round(a.scoreMs / HOP_MS)), col: Math.round(a.timeMs / HOP_MS) }));
    for (const a of fineAnchors) {
        lo[a.row] = Math.max(0, a.col - radius);
        hi[a.row] = Math.min(audio.frames, a.col + radius + 1);
    }
    pin(lo, hi, fineAnchors, 2);
    const chance = chanceCost(fineScore, audio);
    fineScore.restCost = chance * REST_SHARE;
    const options = { lo, hi, skipCost: chance, bend: chance * BEND_SHARE, ...pathLimits(fineAnchors) };
    const fine = warp(fineScore, audio, options);
    if (!fine) throw new AlignError('no-path', 'No way through the recording passes the points already placed');
    onProgress?.(1);
    // Rests say nothing about whether this is the recording of the score
    let sum = 0;
    let compared = 0;
    for (let i = fine.first; i <= fine.last; i++) {
        if (fineScore.rest?.[i]) continue;
        sum += fine.cost[i];
        compared++;
    }
    const quality = compared ? sum / compared / chance : 1;
    // How sure the path is of each place: the cost of the paths that pass somewhere else
    const left = remaining(fineScore, audio, options, fine.offset);
    // How much more the best path costs that passes score step `row` more than `reach` audio steps from this one
    const margin = (row, reach) => {
        const i = Math.min(fine.last, Math.max(fine.first, row));
        let other = Infinity;
        for (let j = lo[i]; j < hi[i]; j++) {
            if (Math.abs(j - fine.path[i]) <= reach) continue;
            const k = fine.offset[i] + j - lo[i];
            other = Math.min(other, fine.forward[k] + left[k]);
        }
        return Math.max(0, (other - fine.total) / chance);
    };
    return { ...fine, shift: best.shift, chance, quality, margin };
}

/** The recording time the path gives a score time, from a straight line through the path around it, or null outside. */
function pathTime(found, scoreMs) {
    const row = scoreMs / HOP_MS;
    if (row < found.first - 1 || row > found.last + 1) return null;
    const reach = Math.round(FIT_WINDOW_MS / HOP_MS);
    const a = Math.max(found.first, Math.round(row) - reach);
    const b = Math.min(found.last, Math.round(row) + reach);
    if (b < a) return null;
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = a; i <= b; i++) {
        const x = i - row;
        const y = found.path[i];
        n++; sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    const spread = n * sxx - sx * sx;
    const slope = spread > 0 ? (n * sxy - sx * sy) / spread : 1;
    return (sy - slope * sx) / n * HOP_MS;
}

const median = (values) => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

function firstAtOrAfter(sorted, value) {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid] < value) lo = mid + 1; else hi = mid;
    }
    return lo;
}

/**
 * Moves a bar's time from the path onto the sounds: the score's note starts around the bar say how far off the path is
 * there, and a note on the bar start itself then takes the onset it lands next to.
 */
function snapBar(found, onsets, noteStarts, scoreMs, timeMs, signals = {}) {
    const deltas = [];
    const first = firstAtOrAfter(noteStarts, scoreMs - NEAR_MS);
    for (let i = first; i < noteStarts.length && noteStarts[i] <= scoreMs + NEAR_MS; i++) {
        const t = pathTime(found, noteStarts[i]);
        const hit = t === null ? null : nearestOnset(onsets, t, MATCH_MS);
        if (hit) deltas.push(hit.deltaMs);
    }
    // `off` is how far the path is from the sounds; the spread of the single differences says how well they agree
    const off = deltas.length >= 3 ? median(deltas) : 0;
    let time = timeMs + off;
    signals.onsets = deltas.length;
    signals.spread = deltas.length >= 3 ? median(deltas.map((d) => Math.abs(d - off))) : MATCH_MS;
    signals.snapped = 0;
    const at = firstAtOrAfter(noteStarts, scoreMs - 5);
    if (at < noteStarts.length && noteStarts[at] <= scoreMs + 5) {
        const hit = nearestOnset(onsets, time, SNAP_MS);
        if (hit) { time = hit.timeMs; signals.snapped = 1; }
    }
    return time;
}

/** The points a person placed, which a run keeps and aligns between. */
const isFixed = (p) => p.source === 'tap' || p.source === 'manual';

/**
 * Maps a score to a recording.
 * @param {object} input
 * @param {object} input.timeline from `buildScoreTimeline`
 * @param {Array} input.notes from `scoreNotes`
 * @param {Float32Array} input.samples the recording, mono
 * @param {number} input.sampleRate
 * @param {Array} [input.points] the recording's stored bar points; tapped and hand-set ones are kept as they are
 * @param {(bars: Array) => void} [input.inspect] told what was measured for each placed bar, for fitting the doubts
 * @param {(share: number) => void} [onProgress]
 * @returns {{ points: Array, doubtful: Array<{ id: string, timeMs: number }>, shift: number, quality: number, unchecked: boolean }}
 *   `unchecked` when the fit is borderline and the person should keep or discard the result
 * @throws {AlignError} `silent`, `no-notes`, `short`, `anchors`, `no-path` or `no-fit`; nothing should be saved then
 */
export function autoAlign({ timeline, notes, samples, sampleRate, points = [], inspect }, onProgress) {
    if (!notes.length || !timeline.bars.length) throw new AlignError('no-notes', 'The score has no notes to compare');
    const fixed = points.filter(isFixed);
    const anchors = resolvePoints(timeline, fixed);
    if (hasOrderProblems(anchors)) throw new AlignError('anchors', 'The points already placed are out of order');

    const audio = audioFeatures(samples, sampleRate, (s) => onProgress?.(s * 0.4));
    const score = scoreFeatures(notes, timeline.totalMs);
    if (!audio.onset.some((v) => v > 0)) throw new AlignError('silent', 'The recording is silent');
    const durationMs = samples.length * 1000 / sampleRate;
    const detail = lengthDetail(timeline.totalMs, durationMs);
    if (audio.frames < score.frames * 0.3) throw new AlignError('short', 'The recording is much shorter than the score', detail);

    const found = alignFeatureSets(score, audio, anchors, (s) => onProgress?.(0.4 + s * 0.55));
    if (!anchors.length && found.quality > REVIEW_QUALITY) throw new AlignError('no-fit', 'The recording does not fit the score', detail);

    const onsets = computeOnsets([samples], sampleRate);
    const noteStarts = notes.map((n) => n.startMs);
    const taken = new Set(fixed.filter((p) => (p.pos || 0) === 0).map((p) => `${p.barIndex}:${p.occurrence || 0}`));
    const borderline = !anchors.length && found.quality > REJECT_QUALITY;
    // A borderline run that gave up before the end (the last part matches no better than chance) goes on at the speed
    // the path had, so the person can check those bars too
    const lastRow = found.last;
    const tailRatio = (() => {
        const from = Math.max(found.first, lastRow - TAIL_SPAN);
        const ratio = lastRow > from ? (found.path[lastRow] - found.path[from]) / (lastRow - from) : 1;
        return Math.min(1.25, Math.max(0.8, ratio));
    })();
    let lastFound = null;
    const placed = [];
    for (const bar of timeline.bars) {
        if (taken.has(`${bar.barIndex}:${bar.occurrence}`)) continue;
        let raw = pathTime(found, bar.startMs);
        const signals = {};
        let time;
        let extrapolated = false;
        if (raw === null) {
            if (!borderline || !lastFound || bar.startMs <= lastFound.scoreMs) continue;
            time = Math.round(lastFound.timeMs + (bar.startMs - lastFound.scoreMs) * tailRatio);
            Object.assign(signals, { onsets: 0, spread: MATCH_MS, snapped: 0, near: 0, margin80: 0, margin240: 0, margin600: 0 });
            extrapolated = true;
        } else {
            time = Math.round(snapBar(found, onsets, noteStarts, bar.startMs, raw, signals));
        }
        const row = Math.round(bar.startMs / HOP_MS);
        if (!extrapolated) {
            signals.near = firstAtOrAfter(noteStarts, bar.startMs + NEAR_MS) - firstAtOrAfter(noteStarts, bar.startMs - NEAR_MS);
            for (const [name, reach] of Object.entries(MARGINS)) signals[name] = found.margin(row, reach);
        }
        if (time < 0 || time >= durationMs) continue;
        // A point may not cross the ones a person placed, nor the bar before it
        const previous = placed.at(-1);
        if (previous && time <= previous.timeMs) continue;
        if (anchors.some((a) => (a.scoreMs < bar.startMs ? time <= a.timeMs : time >= a.timeMs))) continue;

        const a = Math.max(found.first, Math.floor(bar.startMs / HOP_MS));
        const b = Math.min(found.last, Math.ceil(bar.endMs / HOP_MS) - 1);
        if (extrapolated) {
            placed.push({
                id: `p_${bar.barIndex}_${bar.occurrence}_0`, barIndex: bar.barIndex, occurrence: bar.occurrence, pos: 0,
                timeMs: time, source: 'auto', scoreMs: bar.startMs, silent: false, fit: 1, signals, extrapolated: true,
            });
            continue;
        }
        let sum = 0;
        for (let i = a; i <= b; i++) sum += found.cost[i];
        // Nothing in a bar of rest says where it is
        // (the rest ends two steps before the next bar's first note)
        const silent = b - 1 > a && score.rest.subarray(a, b - 1).every(Boolean);
        placed.push({
            id: `p_${bar.barIndex}_${bar.occurrence}_0`, barIndex: bar.barIndex, occurrence: bar.occurrence, pos: 0,
            timeMs: time, source: 'auto', scoreMs: bar.startMs, silent, fit: b >= a ? sum / (b - a + 1) / found.chance : 1, signals,
        });
        lastFound = placed.at(-1);
    }
    const needed = anchors.length ? MIN_ANCHORED_SHARE : MIN_PLACED_SHARE;
    if (placed.length + fixed.length < timeline.bars.length * needed) throw new AlignError('no-fit', 'Too little of the score is in the recording', detail);

    const unchecked = borderline;
    if (unchecked && placed.length < timeline.bars.length) throw new AlignError('no-fit', 'The recording does not fit the score', detail);

    // The share of bars that sit badly says whether this is the recording of this score at all
    const measured = placed.filter((p) => !p.extrapolated);
    const ratios = measured.map((p, i) => {
        const next = measured[i + 1];
        return next ? (next.timeMs - p.timeMs) / (next.scoreMs - p.scoreMs) : null;
    });
    const odd = measured.filter((p, i) => {
        if (p.fit > ODD_QUALITY) return true;
        if (ratios[i] === null) return false;
        const around = ratios.slice(Math.max(0, i - 4), i + 5).filter((r) => r !== null);
        return around.length >= 5 && Math.abs(ratios[i] / median(around) - 1) > ODD_TEMPO;
    });
    if (!anchors.length && odd.length > measured.length * REJECT_ODD_SHARE) throw new AlignError('no-fit', 'The recording does not fit the score', detail);

    // Which bars are worth checking
    const signals = placed.map((p, i) => ({ ...p.signals, edge: Math.min(i, placed.length - 1 - i) }));
    const doubt = doubtOf(signals);
    inspect?.(placed.map((p, i) => ({ id: p.id, barIndex: p.barIndex, occurrence: p.occurrence, timeMs: p.timeMs, doubt: doubt[i], signals: signals[i] })));
    const doubtful = placed.filter((p, i) => p.silent || p.extrapolated || doubt[i] >= DOUBT_AT).map((p) => ({ id: p.id, timeMs: p.timeMs }));

    const merged = [...fixed, ...placed.map(({ scoreMs, fit, signals, silent, extrapolated, ...p }) => p)].sort((a, b) => a.timeMs - b.timeMs);
    onProgress?.(1);
    return { points: merged, doubtful, shift: found.shift, quality: found.quality, unchecked };
}
