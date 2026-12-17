// lookAhead.js
// What the fretboard shows ahead of the cursor: the next notes, and where the fretting hand moves next. Pure: it works
// on the played bars of AlphaTab's MIDI tick lookup (repeats expanded, in play order) and on the score model, with no
// DOM or AlphaTab access.

/** Frets a hand covers without moving: highest minus lowest. */
const HAND_SPAN = 3;
/** Note groups ringed ahead, at most. */
const MAX_GROUPS = 3;
/** How long before a note or a hand move it is shown, in seconds of real time. */
const LEAD_SECONDS = 1.5;

/**
 * Every moment a note is struck on the given tracks, in play order.
 * `playedBars` is `lookup.masterBars`. Returns `[{ tick, notes: [{ string, fret, midiPitch, isDead, trackIndex }] }]`.
 */
export function buildOnsets(playedBars, tracks, stringCount) {
    const byTick = new Map();
    for (const played of playedBars || []) {
        const barIndex = played.masterBar.index;
        for (const track of tracks || []) {
            const bar = track.staves?.[0]?.bars?.[barIndex];
            for (const voice of bar?.voices || []) {
                for (const beat of voice.beats || []) {
                    for (const n of beat.notes || []) {
                        // A tied note is not struck again
                        if (n.isTieDestination || n.string < 1 || n.string > stringCount) continue;
                        const tick = played.start + (beat.playbackStart ?? 0);
                        if (!byTick.has(tick)) byTick.set(tick, []);
                        byTick.get(tick).push({
                            string: n.string,
                            fret: n.fret,
                            midiPitch: n.realValue,
                            isDead: Boolean(n.isDead),
                            trackIndex: track.index
                        });
                    }
                }
            }
        }
    }
    return [...byTick.entries()].sort((a, b) => a[0] - b[0]).map(([tick, notes]) => ({ tick, notes }));
}

/**
 * Splits one track's onsets into hand positions: runs of notes that fit within HAND_SPAN frets. Open strings need
 * no hand, so they neither start nor end a position. An estimate: tabs rarely say which finger plays what.
 * Returns `[{ tick, lo, hi }]` in play order.
 */
export function buildPositions(onsets, trackIndex) {
    const positions = [];
    let current = null;
    for (const onset of onsets) {
        const frets = onset.notes.filter(n => n.trackIndex === trackIndex && n.fret > 0).map(n => n.fret);
        if (!frets.length) continue;
        const lo = Math.min(...frets);
        const hi = Math.max(...frets);
        if (current && Math.max(current.hi, hi) - Math.min(current.lo, lo) <= HAND_SPAN) {
            current.lo = Math.min(current.lo, lo);
            current.hi = Math.max(current.hi, hi);
        } else {
            current = { tick: onset.tick, lo, hi };
            positions.push(current);
        }
    }
    return positions;
}

/**
 * The playback tick of a beat position (`barIndex`, `rel` ticks into the bar). A repeated bar is played more than
 * once: the pass nearest `nearTick` is meant. Returns the tick, or null when the bar is not played.
 */
export function playedPosition(playedBars, barIndex, rel, nearTick = 0) {
    let best = null;
    for (const bar of playedBars || []) {
        if (bar.masterBar.index !== barIndex) continue;
        const tick = bar.start + rel;
        if (best === null || Math.abs(tick - nearTick) < Math.abs(best - nearTick)) best = tick;
    }
    return best;
}

/** The tick range a loop over score bars `startIndex`..`endIndex` plays (their first pass), or null. */
export function loopTicks(playedBars, startIndex, endIndex) {
    const first = (playedBars || []).findIndex(b => b.masterBar.index === startIndex);
    if (first < 0) return null;
    const last = playedBars.find((b, i) => i >= first && b.masterBar.index === endIndex);
    return last ? { start: playedBars[first].start, end: last.end } : null;
}

/** Ticks until `at` is played from `from`, going round the loop when `from` is inside one. Negative or 0: not coming. */
function ticksUntil(at, from, loop) {
    if (!loop || from < loop.start || from >= loop.end) return at - from;
    if (at < loop.start || at >= loop.end) return -1;
    return at > from ? at - from : (loop.end - from) + (at - loop.start);
}

/** `items` (each with a `tick`) still to come, nearest first, with `wait` in ticks. */
function coming(items, from, loop) {
    return items
        .map(item => ({ ...item, wait: ticksUntil(item.tick, from, loop) }))
        .filter(item => item.wait > 0)
        .sort((a, b) => a.wait - b.wait);
}

/** Real seconds until `at` is heard, from the position `tick`. */
function secondsUntil(at, { tick, loop, secondsTo }) {
    // A tick behind `tick` is only reached by going round the loop
    return at > tick ? secondsTo(at) : secondsTo(loop.end) + secondsTo(at) - secondsTo(loop.start);
}

/**
 * The notes to ring: up to MAX_GROUPS onsets, nearest first. A fret already lit or already ringed is left out.
 * `secondsTo(tick)` is the real time until a tick is heard: with it, only onsets within LEAD_SECONDS show, and always
 * the next one however far off. Without it (paused) the next ones show. `lit` holds "string:fret" keys.
 */
export function upcomingGroups(onsets, { tick, loop = null, secondsTo = null, lit = new Set() }) {
    const seen = new Set(lit);
    const groups = [];
    for (const onset of coming(onsets, tick, loop)) {
        if (groups.length >= MAX_GROUPS) break;
        if (groups.length && secondsTo && secondsUntil(onset.tick, { tick, loop, secondsTo }) > LEAD_SECONDS) break;
        const notes = [];
        for (const note of onset.notes) {
            const key = `${note.string}:${note.fret}`;
            if (seen.has(key)) continue;
            seen.add(key);
            notes.push(note);
        }
        if (notes.length) groups.push(notes);
    }
    return groups;
}

/**
 * Stacks the parts' hand moves (`{ lo, hi }`) in as few rows as keep their frets apart, first move on top. Returns
 * `{ rows, moves }`, each move with its `row`.
 */
export function packRows(moves) {
    const rows = [];
    const placed = moves.map(move => {
        let row = rows.findIndex(taken => taken.every(other => move.lo > other.hi || move.hi < other.lo));
        if (row < 0) row = rows.push([]) - 1;
        rows[row].push(move);
        return { ...move, row };
    });
    return { rows: rows.length, moves: placed };
}

/**
 * The hand position to move to next, `{ lo, hi }`, or null. `secondsTo(tick)` is the real time until a tick is heard:
 * with it, a move shows only in its last LEAD_SECONDS. Without it (paused) the next move always shows.
 */
export function upcomingPosition(positions, { tick, loop = null, secondsTo = null }) {
    // The position the hand is in: the last one begun, or the first before any note
    let here = positions[0];
    for (const p of positions) {
        if (p.tick <= tick) here = p;
    }
    const next = coming(positions, tick, loop)[0];
    if (!next) return null;
    // Before the first note the hand is nowhere yet, so the first position counts as a move; a loop can come back to
    // the frets the hand already covers
    if (here && here.tick <= tick && next.lo >= here.lo && next.hi <= here.hi) return null;
    if (secondsTo && secondsUntil(next.tick, { tick, loop, secondsTo }) > LEAD_SECONDS) return null;
    return { lo: next.lo, hi: next.hi };
}
