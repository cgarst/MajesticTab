// cursorGlide.js
// Places the cursor while a recording plays. Synth playback has AlphaTab animate the cursor from beat to beat; a
// recording only has its own time, and setting the tick just drops the cursor on a beat. This puts the cursor where
// the recording is along the line it is on, and is called every frame, so the motion is one continuous sweep (see
// cursorPath.js): the cursor is placed once on reaching a beat (its line, height and page) and only moved after that.
// Everything about timing comes from the caller; this only works out where the cursor is and moves it.

import { createCursorPath } from './cursorPath.js';

/**
 * Positions of the beats on the page, by bar: `Map(barIndex -> [{ rel, bounds }])` from the top staff of each bar,
 * where `bounds` is AlphaTab's BeatBounds. Beats are matched by their offset in the bar (`rel`, in ticks), because the
 * tick lookup's beats belong to the first track and `findBeat` only resolves tracks that are drawn.
 */
function indexBeatBounds(api) {
    const index = new Map();
    for (const system of api.renderer?.boundsLookup?.staffSystems || []) {
        for (const masterBar of system.bars || []) {
            const trackBar = masterBar.bars?.[0];
            const beats = (trackBar?.beats || []).map(b => ({ rel: b.beat?.playbackStart ?? 0, bounds: b }));
            if (beats.length) index.set(masterBar.index, beats);
        }
    }
    return index;
}

const startOf = (b) => b.onNotesX ?? b.visualBounds?.x ?? b.realBounds?.x ?? 0;

/**
 * @param {object} api AlphaTab API (its `customCursorHandler` is what moves the cursor)
 * @param {{ bars: Array }} map from `buildBeatMap`: the bars as played, with their start ticks
 */
export function createCursorGlide(api, map) {
    let index = null;
    let placed = null; // the beat the cursor was last placed on
    let paths = new Map(); // bar entry as played -> the path in time of the line it is on
    const stale = () => { index = null; placed = null; paths = new Map(); };
    api.renderFinished?.on(stale);

    const beatsOf = (barIndex) => {
        index ||= indexBeatBounds(api);
        return index.get(barIndex) || null;
    };

    const lineOf = (beat) => beat?.barBounds?.masterBarBounds?.staffSystemBounds;

    /** Whether bar entry `i + 1` carries on to the right of entry `i` on the same line (not a new line or a repeat). */
    const runsOn = (i) => {
        const a = map.bars[i] && beatsOf(map.bars[i].barIndex);
        const b = map.bars[i + 1] && beatsOf(map.bars[i + 1].barIndex);
        if (!a || !b) return false;
        return lineOf(a[0].bounds) === lineOf(b[0].bounds) && startOf(b[0].bounds) > startOf(a[a.length - 1].bounds);
    };

    /** The path along the stretch of one line that bar entry `entry` is played in. */
    function pathAt(entry, timeOf) {
        let path = paths.get(entry);
        if (path) return path;
        let first = entry;
        while (runsOn(first - 1)) first--;
        const knots = [];
        let i = first;
        for (;; i++) {
            const bar = map.bars[i];
            for (const b of beatsOf(bar.barIndex)) knots.push({ t: timeOf(bar.startTick + b.rel), x: startOf(b.bounds) });
            if (!runsOn(i)) break;
        }
        // After the last note the line runs on to the end of its bar
        const bar = map.bars[i];
        const beats = beatsOf(bar.barIndex);
        const box = beats[beats.length - 1].bounds.barBounds?.masterBarBounds?.visualBounds;
        const endX = box ? box.x + box.w : null;
        if (endX !== null && endX > knots[knots.length - 1].x) knots.push({ t: timeOf(bar.endTick), x: endX });
        path = createCursorPath(knots);
        for (let k = first; k <= i; k++) paths.set(k, path); // horizontal layout: one line holds the whole song
        return path;
    }

    return {
        /**
         * The beat drawn at `tick` (the last one starting at or before it) and the one drawn after it, which may be
         * the first of the next bar played. The cursor moves between the beats that are drawn, which are not all the
         * beats in the tick lookup: tracks that are not shown have their own.
         * @returns {{ from: object, fromTick: number, barIndex: number, next: {bounds: object, tick: number}|null }|null}
         */
        locate(tick) {
            let barEntry = -1;
            for (let i = 0; i < map.bars.length && map.bars[i].startTick <= tick; i++) barEntry = i;
            const bar = map.bars[barEntry];
            const beats = bar && beatsOf(bar.barIndex);
            if (!beats) return null;
            const rel = tick - bar.startTick;
            let at = 0;
            for (let k = 0; k < beats.length; k++) if (beats[k].rel <= rel) at = k;
            let next = null;
            if (beats[at + 1]) {
                next = { bounds: beats[at + 1].bounds, tick: bar.startTick + beats[at + 1].rel };
            } else {
                const following = map.bars[barEntry + 1];
                const firstOfNext = following && beatsOf(following.barIndex)?.[0];
                if (firstOfNext) next = { bounds: firstOfNext.bounds, tick: following.startTick + firstOfNext.rel };
            }
            return { from: beats[at].bounds, fromTick: bar.startTick + beats[at].rel, barIndex: bar.barIndex, entry: barEntry, next };
        },
        /**
         * Draws the cursor where it is at `time` on the located beat's line.
         * @param {(tick:number) => number} timeOf when a tick is due, on the same clock as `time`
         * @returns {boolean} true when it reached another beat and was placed anew
         */
        draw(located, time, timeOf, { replace = false } = {}) {
            const handler = api.customCursorHandler;
            if (!handler || !located?.from) return false;
            const x = pathAt(located.entry, timeOf)(time);
            const arrived = replace || located.from !== placed;
            if (arrived) {
                placed = located.from;
                handler.placeBeatCursorNow(null, located.from, x);
            }
            handler.moveCursorX(x);
            return arrived;
        },
        /** The path along the line bar entry `entry` is on (see cursorPath.js), or null when that bar is not drawn. */
        pathAt(entry, timeOf) {
            const bar = map.bars[entry];
            return bar && beatsOf(bar.barIndex) ? pathAt(entry, timeOf) : null;
        },
        /** The sync points changed: the paths are timed afresh. */
        retime() { paths = new Map(); },
        /** Something else may have moved the cursor: the next draw places it anew. */
        reset() { placed = null; },
        destroy() {
            api.renderFinished?.off?.(stale);
        }
    };
}
