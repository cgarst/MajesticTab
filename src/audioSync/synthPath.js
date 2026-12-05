// synthPath.js
// Where the cursor travels while the synth plays. AlphaTab says when each beat starts; between those calls the cursor
// follows the same path along the line as it does under a recording (cursorPath.js), drawn every frame from a
// smoothed clock, in the score's own time. This works out the path and the clock; drawing is the caller's. No DOM.

import { buildBeatMap, candidatesForBeat } from './beatMap.js';
import { createCursorGlide } from './cursorGlide.js';
import { createSmoothClock } from './smoothClock.js';
import { buildScoreTimeline, playedBarsFromLookup, tickToScoreMs } from './scorePositions.js';

const OVERRUN_MS = 50;     // AlphaTab's next call can be a few frames late: the cursor carries on this long, no further
const TICK_SLACK = 960;    // the position read at a call can trail the beat it is for by this much (ticks)

/**
 * @param {object} api AlphaTab API
 * @param {object} lookup its MIDI tick lookup
 */
export function createSynthPath(api, lookup) {
    const map = buildBeatMap(lookup);
    const timeline = buildScoreTimeline(playedBarsFromLookup(lookup), api.score?.tempo);
    const glide = createCursorGlide(api, map);
    const clock = createSmoothClock();
    const timeOf = (tick) => tickToScoreMs(timeline, tick);
    let run = null; // { path, from, until, at, rate }

    return {
        lookup,
        /**
         * AlphaTab started a beat.
         * @param {object} beat the model beat
         * @param {{ tick: number, at: number, lastsMs: number, rate: number, resumeTick?: number }} when `tick`: the
         *   playback position, which tells the pass of a repeated bar; `lastsMs`: wall-clock time the beat has left;
         *   `resumeTick`: where playback is inside the beat, when it starts there rather than on the beat
         * @returns {boolean} false when there is no path for this beat
         */
        beat(beat, { tick, at, lastsMs, rate, resumeTick = null }) {
            const passes = candidatesForBeat(map, beat);
            const pass = [...passes].reverse().find((p) => p.tick <= tick + TICK_SLACK) || passes[0];
            if (!pass) return false;
            const entry = map.bars.findIndex((b) => b.barIndex === pass.barIndex && b.occurrence === pass.occurrence);
            const path = glide.pathAt(entry, timeOf);
            if (!path) return false;
            const onset = timeOf(pass.tick);
            const end = onset + lastsMs * rate;
            const from = resumeTick === null ? onset : Math.min(end, Math.max(onset, timeOf(resumeTick)));
            run = { path, from, until: end + OVERRUN_MS * rate, at, rate };
            return true;
        },
        /** The cursor's score x for the frame at `frameMs`, or null before any beat. */
        x(frameMs) {
            if (!run) return null;
            const due = run.from + (frameMs - run.at) * run.rate;
            const held = due >= run.until;
            return run.path(Math.min(run.until, clock.update(held ? run.until : due, frameMs, { rate: run.rate, hold: held })));
        },
        /** Playback stopped or jumped: the next beat starts the clock afresh. */
        stop() { run = null; clock.reset(); },
        get running() { return run !== null; },
        destroy() { glide.destroy(); }
    };
}
