// audioSyncController.js
// Wires a MediaSource, a list of sync points and the loaded score to the follower. Points are stored by score
// position (`{ id, barIndex, occurrence, pos, timeMs }`); `scoreMs` is derived from the score's MIDI tick lookup
// whenever the score or the points change.

import {
    getMidiTickLookup, getAudioLatencyMs, synthPlayerState, onUserSeekTick, setExternalPlayback, updateContinuousPlaybackScroll,
    reanchorPlaybackScroll, playClick, drumClickMask, onTransportEvent
} from '../gpProcessor/gpPlayer.js';
import { buildScoreTimeline, playedBarsFromLookup, buildClickList, tickToScoreMs, scoreMsToTick } from './scorePositions.js';
import { scoreToMedia, mediaToScore, ratioAtScore } from './syncMap.js';
import { buildBeatMap } from './beatMap.js';
import { createCursorGlide } from './cursorGlide.js';
import { resolvePoints } from './pointCheck.js';
import { createFollower } from './follower.js';
import { createHeardClock } from './heardClock.js';
import { createSmoothClock } from './smoothClock.js';
import { fretboardController } from '../fretboard/fretboardController.js';
import { hasOrderProblems, validatePoints } from './syncMap.js';

/** Largest start <= tick (binary search); the tick itself when there are no beats. */
function snapTo(starts, tick) {
    if (!starts.length) return tick;
    let lo = 0;
    let hi = starts.length - 1;
    let found = 0;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= tick) { found = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return starts[found];
}

let active = null;
let suspended = false;

/** While suspended (tap mode) no follower runs, so the cursor isn't moved by the points being edited. */
export function setAudioSyncSuspended(on) {
    suspended = Boolean(on);
    if (suspended) stopAudioSync();
}

/**
 * Starts following `source` with `storedPoints`. Replaces any earlier session. Returns the session
 * (`stop()`, `setPoints(points)`, `problems()`), or null when no score is loaded. With `alignToCursor` the recording
 * is moved to where the cursor is (as left by the synth or another recording) instead of the cursor jumping to it.
 */
export function startAudioSync({ source, points: storedPoints, alignToCursor = false }) {
    stopAudioSync();
    if (suspended) return null;
    const api = window.gpApi;
    const lookup = api && getMidiTickLookup(api);
    if (!api?.score || !lookup) return null;
    const timeline = buildScoreTimeline(playedBarsFromLookup(lookup), api.score.tempo);
    const map = buildBeatMap(lookup);
    const starts = map.ticks; // every note start: the cursor is told the beat it is on, or a paused click jumps back
    const glide = createCursorGlide(api, map);
    const clock = createHeardClock({ source, getLatencyMs: getAudioLatencyMs });
    let stored = storedPoints;
    let resolved = resolvePoints(timeline, stored);

    const smooth = createSmoothClock();
    let reanchor = false; // playback just started: the view goes to the cursor, even if the reader scrolled away

    // When a tick of the score is heard in the recording
    const mediaTimeOf = (tick) => scoreToMedia(resolved, tickToScoreMs(timeline, tick));

    // The cursor travels each line with the recording (so a bar of rests is a smooth sweep, not a stop and a jump).
    // While playing it is drawn every frame from the recording's time; paused, whenever the recording is moved.
    function drawAt(heard, playing) {
        const tick = scoreMsToTick(timeline, mediaToScore(resolved, heard));
        const located = glide.locate(tick);
        if (!located) return;
        // Paused, AlphaTab may have placed it since the last draw, so it is placed anew
        glide.draw(located, heard, mediaTimeOf, { replace: !playing });
        // The view follows the cursor down the page as it does for the synth. Tap mode has its own toolbar and scrolling.
        if (playing && !document.body.classList.contains('sync-mode')) {
            if (reanchor) { reanchor = false; reanchorPlaybackScroll(tick, located.barIndex); }
            else updateContinuousPlaybackScroll(tick, false, null, located.barIndex);
        }
    }
    function drawPaused() {
        if (!source.isPlaying() && !source.isBuffering?.()) drawAt(clock.heard(), false);
    }
    function drawFrame(frameMs) {
        const rate = source.getRate?.() || 1;
        const heard = clock.heard();
        // Until the sound reaches the start of this run the cursor stands where playback began
        const waiting = clock.waitMs() > 0;
        // The recording was read some way into the frame: take it back to the frame's own time
        const measured = waiting ? heard : heard - Math.max(0, performance.now() - frameMs) * rate;
        drawAt(smooth.update(measured, frameMs, { rate, hold: waiting }), true);
    }
    // Where the recording is in the score, and how long until it reaches a later tick: for the page-turn countdown
    function scorePosition() {
        if (source.isBuffering?.()) return null;
        const heard = clock.heard();
        const rate = source.getRate?.() || 1;
        return { tick: scoreMsToTick(timeline, mediaToScore(resolved, heard)), secondsTo: (tick) => (mediaTimeOf(tick) - heard) / rate / 1000 };
    }
    function driveCursor(on) {
        if (api.customCursorHandler) api.customCursorHandler.externallyDriven = on;
    }
    // AlphaTab drops the cursor on the beat when the tick is set; paused, it is put back where the recording is
    function setCursorTick(tick) {
        const handler = api.customCursorHandler;
        if (handler) {
            const go = () => { clearTimeout(fallback); handler.afterNextPlace = null; drawPaused(); };
            const fallback = setTimeout(go, 120);
            handler.afterNextPlace = go;
        }
        api.tickPosition = tick;
    }

    // Metronome: the clicks are the score's beats, placed in the recording through the sync points, so they follow
    // the recording's tempo. Scheduled a little ahead on the click audio context so they stay steady.
    const clicks = buildClickList(playedBarsFromLookup(lookup), timeline);
    const firstClickAtOrAfter = (scoreMs) => {
        let lo = 0;
        let hi = clicks.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (clicks[mid].ms < scoreMs) lo = mid + 1; else hi = mid;
        }
        return lo;
    };
    const LOOKAHEAD_MS = 120;
    let nextClick = 0;
    let lastNow = null;
    let skipClickIndex = null;
    const clickTimer = setInterval(() => {
        if (!synthPlayerState.metronomeEnabled || !source.isPlaying() || source.isBuffering?.()) { lastNow = null; return; }
        const rate = source.getRate?.() || 1;
        const nowMs = source.getTimeMs();
        if (lastNow === null || nowMs < lastNow - 260 * rate || nowMs - lastNow > 400 * rate) {
            nextClick = firstClickAtOrAfter(mediaToScore(resolved, nowMs));
            if (lastNow === null && skipClickIndex !== null) {
                nextClick = Math.max(nextClick, skipClickIndex + 1);
                skipClickIndex = null;
            }
            lastNow = nowMs;
        } else {
            lastNow = Math.max(lastNow, nowMs);
        }
        const mask = drumClickMask({ recording: true });
        while (nextClick < clicks.length) {
            const at = scoreToMedia(resolved, clicks[nextClick].ms);
            if (at > nowMs + LOOKAHEAD_MS * rate) break;
            if ((!mask || mask[nextClick]) && at >= nowMs - 5) playClick(clicks[nextClick].accent, Math.max(0, (at - nowMs) / rate / 1000));
            nextClick++;
        }
    }, 25);

    // A count-in for starting the recording here: one bar of beats at the recording's tempo at this spot.
    function countInPlan() {
        const nowMs = source.getTimeMs();
        const scoreMs = mediaToScore(resolved, nowMs);
        let i = Math.max(0, firstClickAtOrAfter(scoreMs) - 1);
        while (i > 0 && !clicks[i].accent) i--;
        const bar = clicks[i];
        if (!bar) return null;
        let beats = 1;
        while (clicks[i + beats] && !clicks[i + beats].accent) beats++;
        const startMedia = scoreToMedia(resolved, bar.ms);
        const endMedia = scoreToMedia(resolved, clicks[i + beats] ? clicks[i + beats].ms : bar.ms + beats * 500);
        const rate = source.getRate?.() || 1;
        const intervalMs = Math.min(3000, Math.max(150, (endMedia - startMedia) / beats / rate));
        const startIdx = firstClickAtOrAfter(mediaToScore(resolved, nowMs - 20 * rate));
        const mask = drumClickMask({ recording: true });
        const downbeatAtStart = Boolean(clicks[startIdx] && Math.abs(scoreToMedia(resolved, clicks[startIdx].ms) - nowMs) < 40 * rate);
        const downbeatMasked = Boolean(mask && !mask[startIdx]);
        return { beats, intervalMs, isBeatOne: startIdx === 0, downbeatIndex: startIdx, downbeatAtStart, downbeatMasked };
    }

    const follower = createFollower({
        source,
        timeline,
        getPoints: () => resolved,
        setTick: setCursorTick,
        snapToBeat: (tick) => snapTo(starts, tick),
        getHeardMs: (t) => clock.heard(t)
    });
    // The recording is the clock, so putting the cursor somewhere means moving the recording there too: otherwise
    // the next play carries on from where it was and the cursor jumps back to match it.
    const seekRecordingToTick = (tick) => {
        // Land a hair inside the beat, so mapping back (which rounds) cannot fall on the beat before it
        const mediaMs = scoreToMedia(resolved, tickToScoreMs(timeline, tick)) + 1;
        source.seek(Math.max(0, mediaMs));
        clock.reset();
        smooth.reset();
        follower.refresh();
    };
    const stopListeningForSeeks = onUserSeekTick(seekRecordingToTick);

    // The recording is the clock, so AlphaTab's own loop range cannot stop it: the loop is kept here. The range is
    // the first pass of the bars (a loop end after a repeat still ends at the first time it is played).
    function loopRangeTicks() {
        if (!synthPlayerState.loopEnabled) return null;
        const first = map.bars.find(b => b.barIndex === synthPlayerState.loopStartMeasure - 1);
        if (!first) return null;
        const last = map.bars.find(b => b.barIndex === synthPlayerState.loopEndMeasure - 1 && b.startTick >= first.startTick);
        return last ? { start: first.startTick, end: last.endTick } : null;
    }
    let lastWrapAt = 0;
    function enforceLoop(force = false) {
        const range = loopRangeTicks();
        if (!range || source.isBuffering?.()) return;
        if (!force && !source.isPlaying()) return;
        const heard = clock.heard();
        const tick = scoreMsToTick(timeline, mediaToScore(resolved, heard));
        if (tick >= range.start && tick < range.end) return;
        const now = performance.now();
        if (now - lastWrapAt < 250) return; // the clock is stale right after a seek
        lastWrapAt = now;
        seekRecordingToTick(range.start);
        setCursorTick(range.start);
    }
    // Choosing a loop (a part, the loop button, the range fields) moves the recording into it, playing or not
    const stopListeningForLoop = onTransportEvent((e) => { if (e.type === 'loop') enforceLoop(true); });
    // The cursor stops with the recording and picks up where it is on play
    const stopListeningToSource = source.on?.((e) => {
        if (e.type === 'rate') { smooth.reset(); drawPaused(); }
        else if (e.type === 'state' || e.type === 'buffering') {
            if (e.type === 'state' && source.isPlaying()) { clock.restart(); reanchor = true; }
            smooth.reset();
            glide.reset();
            driveCursor(source.isPlaying());
            setExternalPlayback(source.isPlaying(), scorePosition);
        }
    });
    driveCursor(source.isPlaying());
    setExternalPlayback(source.isPlaying(), scorePosition);

    active = {
        source,
        /** The playback tick being heard, or null while the recording is not playing. */
        tickNow: () => (source.isPlaying() ? scoreMsToTick(timeline, mediaToScore(resolved, clock.heard())) : null),
        setPoints(next) {
            stored = next;
            resolved = resolvePoints(timeline, stored);
            glide.retime();
            follower.refresh();
        },
        countInPlan,
        skipCountInDownbeat(idx) {
            skipClickIndex = idx;
        },
        /** Multiplier on the written tempo at score time `scoreMs`: how fast the recording plays it, at the current rate. */
        tempoFactorAt: (scoreMs) => ratioAtScore(resolved, scoreMs) * (source.getRate?.() || 1),
        problems: () => validatePoints(resolved),
        usable: () => !hasOrderProblems(resolved),
        stop() {
            clearInterval(clickTimer);
            stopListeningForSeeks();
            stopListeningForLoop();
            stopListeningToSource?.();
            setExternalPlayback(false);
            driveCursor(false);
            if (api.customCursorHandler) api.customCursorHandler.afterNextPlace = null;
            glide.destroy();
            follower.stop();
            stopFretLoop();
            if (active === this) active = null;
        }
    };
    if (alignToCursor) {
        const tick = api.tickPosition;
        if (Number.isFinite(tick)) seekRecordingToTick(snapTo(starts, tick));
    }
    follower.start();

    // Every frame: the cursor, and the fretboard at the exact position and for every visible track (the follower's
    // ticks only change per drawn beat of the top staff, which is slower than a busier track plays).
    let fretFrame = 0;
    const fretLoop = (frameMs) => {
        fretFrame = requestAnimationFrame(fretLoop);
        enforceLoop();
        if (!source.isPlaying() || source.isBuffering?.()) return;
        drawFrame(frameMs);
        const heard = clock.heard();
        const tick = scoreMsToTick(timeline, mediaToScore(resolved, heard));
        let bar = null;
        for (let i = 0; i < map.bars.length && map.bars[i].startTick <= tick; i++) bar = map.bars[i];
        if (bar) fretboardController.followPosition(bar.barIndex, tick - bar.startTick);
    };
    fretFrame = requestAnimationFrame(fretLoop);
    const stopFretLoop = () => cancelAnimationFrame(fretFrame);
    return active;
}

export function stopAudioSync() {
    active?.stop();
    active = null;
}

export function getAudioSyncSession() {
    return active;
}

/** The loaded score's timeline and AlphaTab API, or null until a score is ready. */
export function getScoreContext() {
    const api = window.gpApi;
    const lookup = api && getMidiTickLookup(api);
    if (!api?.score || !lookup) return null;
    return { api, timeline: buildScoreTimeline(playedBarsFromLookup(lookup), api.score.tempo) };
}
