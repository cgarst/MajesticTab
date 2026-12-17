// neckPresence.js
// Which per-track necks are on screen at a moment: a part's neck arrives a little before it plays, leaves a little after,
// and stays through short rests. Worked out from the whole score, so the answer depends only on the position and seeking,
// pausing and the cast agree. Pure, on the played bars of AlphaTab's MIDI tick lookup and the score model.

const LEAD = 4;           // seconds a neck shows before its part plays
const TAIL = 2;           // seconds it stays after its last note stops
const BRIDGE = 12;        // a rest shorter than this leaves it up
const MIN_AWAY = 6;       // and it never goes for less than this
const SHORT_LOOP = 30;    // a loop up to this long keeps every part it plays

/** Ranges `[start, end]` sorted by start, joined while `near(endOfOne, startOfNext)`. */
function join(ranges, near) {
    const out = [];
    for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
        const last = out[out.length - 1];
        if (last && (start <= last[1] || near(last[1], start))) last[1] = Math.max(last[1], end);
        else out.push([start, end]);
    }
    return out;
}

/** The playback ticks over which notes of `tracks` sound. */
function soundingSpans(playedBars, tracks) {
    const spans = [];
    for (const played of playedBars) {
        for (const track of tracks) {
            for (const staff of track.staves || []) {
                if (staff.isPercussion) continue;
                for (const voice of staff.bars?.[played.masterBar.index]?.voices || []) {
                    for (const beat of voice.beats || []) {
                        if (!beat.notes?.length) continue;
                        const start = played.start + (beat.playbackStart ?? 0);
                        spans.push([start, start + (beat.playbackDuration ?? 0)]);
                    }
                }
            }
        }
    }
    return join(spans, () => false);
}

/**
 * For each neck (its list of tracks): when it sounds and when it shows, both as tick ranges. A neck arrives and leaves
 * on a bar line. `seconds(tick)` is the real time of a tick from the start.
 */
export function buildPresence(playedBars, necks, seconds) {
    return necks.map((tracks) => {
        const spans = soundingSpans(playedBars, tracks);
        const windows = join(spans, (end, start) => seconds(start) - seconds(end) < BRIDGE).map(([start, end]) => {
            const from = seconds(start) - LEAD;
            const to = seconds(end) + TAIL;
            const first = [...playedBars].reverse().find(bar => seconds(bar.start) <= from) || playedBars[0];
            const last = playedBars.find(bar => seconds(bar.end) >= to) || playedBars[playedBars.length - 1];
            return [first.start, last.end];
        });
        return { spans, windows: join(windows, (end, start) => seconds(start) - seconds(end) < MIN_AWAY) };
    });
}

/**
 * Which necks show at `tick`. When every part rests, the ones that showed last stay (before the first, those that play
 * first), so the area is never blank. `loop` is the looped `{ start, end }` ticks, or null.
 */
export function shownAt(presence, tick, { loop = null, seconds = null } = {}) {
    const looped = loop && seconds && tick >= loop.start && tick < loop.end && seconds(loop.end) - seconds(loop.start) <= SHORT_LOOP;
    const shown = presence.map(({ spans, windows }) =>
        windows.some(([start, end]) => tick >= start && tick < end)
        || Boolean(looped && spans.some(([start, end]) => start < loop.end && end > loop.start)));
    if (shown.includes(true)) return shown;
    const ended = presence.map(({ windows }) => Math.max(-Infinity, ...windows.map(w => w[1]).filter(end => end <= tick)));
    const latest = Math.max(...ended);
    if (latest > -Infinity) return ended.map(end => end === latest);
    const starts = presence.map(({ windows }) => windows[0]?.[0] ?? Infinity);
    const soonest = Math.min(...starts);
    return starts.map(start => soonest === Infinity || start === soonest);
}
