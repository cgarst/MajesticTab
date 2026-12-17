// drumCoverage.js
// "Without drums": which beats of a score the metronome clicks, given where the drums play. Pure (no DOM, no AlphaTab
// calls: the score is read as plain data), so tests/drumCoverage.test.mjs covers it.
//
// A beat is covered when a drum hit falls in it. A hit with no other near it (a crash left ringing) is not keeping time
// and covers nothing. The click sounds through uncovered stretches of a bar or more; shorter ones stay silent, so
// half-time grooves, syncopation and short stops do not make it flicker.
//
// Once clicking, it stays on through stabs and accents until the drums settle into a beat: a bar's length with a hit in
// every beat, or a bar whose rhythm the next bar repeats.

/** A hit this far before a beat belongs to it. */
const EARLY_TICKS = 30;
/** Hits closer than this are one stroke (a flam, a kick under a crash), not company for each other. */
const SAME_STROKE_TICKS = 120;

export const isDrumTrack = (track) => Boolean(
    track?.isPercussion || track?.playbackInfo?.primaryChannel === 9 || track?.staves?.some((s) => s.isPercussion)
);

/** Is any note struck on a drum track of this score. */
export const scoreHasDrums = (score) => Boolean(score?.tracks?.some((t) => isDrumTrack(t) && t.staves?.some(
    (s) => s.bars?.some((bar) => bar.voices?.some((v) => v.beats?.some((b) => b.notes?.some((n) => !n.isTieDestination))))
)));

/** The playback ticks of every note struck by the given tracks, in order, repeats expanded. */
export function drumHitTicks(score, playedBars, trackIndices) {
    const ticks = new Set();
    for (const index of trackIndices) {
        for (const staff of score?.tracks?.[index]?.staves || []) {
            for (const played of playedBars) {
                for (const voice of staff.bars?.[played.barIndex]?.voices || []) {
                    for (const beat of voice.beats || []) {
                        if (beat.notes?.some((n) => !n.isTieDestination)) ticks.add(played.start + beat.playbackStart);
                    }
                }
            }
        }
    }
    return [...ticks].sort((a, b) => a - b);
}

/** The hits that have company within two beats or half a bar, whichever is longer. */
function timekeepingHits(beats, hits) {
    let b = 0;
    return hits.filter((hit, i) => {
        while (b + 1 < beats.length && beats[b + 1].tick <= hit + EARLY_TICKS) b++;
        const reach = Math.max(2 * beats[b].beatTicks, beats[b].barTicks / 2);
        const company = (step) => {
            for (let j = i + step; j >= 0 && j < hits.length; j += step) {
                const gap = Math.abs(hits[j] - hit);
                if (gap >= SAME_STROKE_TICKS) return gap <= reach;
            }
            return false;
        };
        return company(-1) || company(1);
    });
}

/** Do the drums settle into a beat at beat `i`: a bar's length with every beat covered, or a bar the next one repeats. */
function settles(beats, covered, hits, i) {
    const { tick, barTicks } = beats[i];
    let length = 0;
    for (let j = i; j < beats.length && covered[j]; j++) {
        length += beats[j].beatTicks;
        if (length >= barTicks) return true;
    }
    if (!beats[i].accent) return false;
    const next = beats.find((b, j) => j > i && b.accent);
    if (next?.barTicks !== barTicks) return false;
    const rhythm = (start) => hits.filter((h) => h >= start - EARLY_TICKS && h < start + barTicks - EARLY_TICKS)
        .map((h) => Math.round((h - start) / SAME_STROKE_TICKS)).join();
    const here = rhythm(tick);
    return here !== '' && here === rhythm(next.tick);
}

/**
 * Which beats click: `beats` is playedBeats' list (`{ tick, beatTicks, barTicks }`), `hits` the drum hit ticks in order.
 * Returns one boolean per beat.
 */
export function clicksWithoutDrums(beats, hits) {
    const kept = beats.length ? timekeepingHits(beats, hits) : [];
    let h = 0;
    const covered = beats.map((beat, i) => {
        const end = beats[i + 1]?.tick ?? beat.tick + beat.beatTicks;
        while (h < kept.length && kept[h] < beat.tick - EARLY_TICKS) h++;
        return h < kept.length && kept[h] < end - EARLY_TICKS;
    });
    const clicks = beats.map(() => false);
    for (let i = 0; i < beats.length;) {
        if (covered[i]) { i++; continue; }
        let end = i;
        let length = 0;
        while (end < beats.length && !covered[end]) length += beats[end++].beatTicks;
        if (length >= beats[i].barTicks) {
            while (end < beats.length && !settles(beats, covered, hits, end)) end++;
            clicks.fill(true, i, end);
        }
        i = end;
    }
    return clicks;
}
