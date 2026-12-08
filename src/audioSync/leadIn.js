// leadIn.js
// A recording in a Guitar Pro file can start at the first note of an opening bar that begins with rests, while the file's
// first sync point still says it starts at the top of that bar. The whole bar is then squeezed into what is left of it, so
// the cursor races and the tempo reads absurdly high. Pure, so it can be unit tested (tests/audioSync/leadIn.test.mjs).

const TICKS_PER_QUARTER = 960;

/** How far into the first bar the first note of any track sits (0 to 1), or 0 when the bar holds no note. */
export function firstNotePos(score) {
    const length = score?.masterBars?.[0]?.calculateDuration?.();
    if (!length) return 0;
    let first = length;
    for (const track of score.tracks || []) {
        for (const staff of track.staves || []) {
            for (const voice of staff.bars?.[0]?.voices || []) {
                for (const beat of voice.beats || []) {
                    if (!beat.isRest && !beat.isEmpty) first = Math.min(first, beat.playbackStart);
                }
            }
        }
    }
    return first < length ? first / length : 0;
}

/** Tempo in quarter notes per minute that the recording plays from point `a` to point `b`. */
function tempoBetween(score, a, b) {
    let ticks = 0;
    for (let i = a.barIndex; i < b.barIndex; i++) ticks += score.masterBars[i].calculateDuration();
    ticks += b.pos * (score.masterBars[b.barIndex]?.calculateDuration() || 0)
        - a.pos * score.masterBars[a.barIndex].calculateDuration();
    return ticks / TICKS_PER_QUARTER * 60000 / (b.timeMs - a.timeMs);
}

/**
 * Moves the first point from the top of bar 1 to its first note when the points as written play that bar more than twice as
 * fast as what follows, and the move brings it back within that range. Otherwise returns the points as they are.
 * Points are `{ barIndex, occurrence, pos, timeMs }` in playing order.
 */
export function pinLeadIn(score, points) {
    const [first, second, third] = points;
    if (!second || first.barIndex !== 0 || first.occurrence !== 0 || first.pos !== 0 || first.timeMs !== 0) return points;
    const pos = firstNotePos(score);
    if (!pos || (second.barIndex === 0 && second.pos <= pos)) return points;
    const usual = third ? tempoBetween(score, second, third) : score.tempo;
    const pinned = { ...first, pos };
    const after = tempoBetween(score, pinned, second);
    if (!(tempoBetween(score, first, second) > usual * 2) || !(after >= usual / 2 && after <= usual * 2)) return points;
    return [pinned, ...points.slice(1)];
}
