// pedalMarks.js
// "Shift Frets" with a pitch pedal (Guitar): says over the score where to press it and where to let go. With NAM Rig
// following the tab, its own marks say it too (rig/rig.js), and these give way to them.

import { getAudioSyncSession, getScoreContext } from '../audioSync/audioSyncController.js';
import { clearScoreMarks, drawScoreMarks } from '../rig/scoreMarks.js';

const EVERY = 100; // ms
let timer = 0;
let timed = null; // { score, timeline }

const openScore = () => window.gpState?.canvases?.[0]?.api?.score || null;

/** The written bar playback is in, or the cursor was put in. */
function barNow(score) {
    if (timed?.score !== score) {
        const context = getScoreContext();
        if (context?.api.score !== score) return 0; // the synth is not ready yet
        timed = { score, timeline: context.timeline };
    }
    const tick = getAudioSyncSession()?.tickNow() ?? window.gpApi.tickPosition;
    const { bars } = timed.timeline;
    return (bars.find((b) => tick < b.endTick) || bars[bars.length - 1])?.barIndex ?? 0;
}

function follow() {
    const score = openScore();
    const summary = score?._adaptSummary;
    if (!summary?.pedal) return stop();
    const shifts = score.masterBars.map(() => 0);
    for (const part of summary.sections) shifts.fill(part.semitones, part.from, part.to + 1);
    drawScoreMarks({ by: 'pedal', pedal: true, shifts, bar: barNow(score) });
}

function stop() {
    clearInterval(timer);
    timer = 0;
    timed = null;
    clearScoreMarks('pedal');
}

function sync() {
    if (!openScore()?._adaptSummary?.pedal) stop();
    else if (!timer) timer = setInterval(follow, EVERY);
}

export function initPedalMarks() {
    document.addEventListener('guitar:overrides-changed', sync);
    window.addEventListener('majestictab:file-loaded', sync);
}
