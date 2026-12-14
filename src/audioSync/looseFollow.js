// looseFollow.js
// A Guitar Pro tab whose Original recording has no sync points cannot be followed beat by beat, but the page can still
// keep up with it roughly: the recording's length is laid over the score's length (repeats expanded, as the synth
// plays it) and a reading marker, the one the text tabs have, glides down the left edge of the score at that pace. It is
// not tied to a staff group: it sweeps down through the line of music the estimate is in and on into the next, the page
// scrolls to keep it in view (or turns when it reaches the end of the page), and there is no cursor, because the estimate
// is off by a few bars. Nothing is stored: a recording that needs to be exact gets map points (Mapping, in the Sound panel).

import { getActiveRecording } from './realAudioController.js';
import { getSongKey, playerState, onYouTubeEvent } from '../soundPlayer.js';
import { loadRecord, diagnoseRecordLoss, SYNC_CHANGED_EVENT } from './syncStore.js';
import { AUDIO_FILE_SHOWN_EVENT } from './audioFilePlayer.js';
import { getAudioSyncSession } from './audioSyncController.js';
import { isJamGuestFollowing, JAM_BRIDGE_EVENT } from './jamBridge.js';
import { midiSynthActive } from '../classtab/midiSynth.js';
import { getMidiTickLookup, emitEstimatedPosition, onUserSeekTick, onTransportEvent } from '../gpProcessor/gpPlayer.js';
import { followTarget, glide } from '../textSync/readingLine.js';
import { buildBeatMap } from './beatMap.js';
import { createCursorGlide } from './cursorGlide.js';
import { buildScoreTimeline, playedBarsFromLookup, scoreMsToPosition, scoreMsToTick, tickToScoreMs } from './scorePositions.js';

export const LOOSE_EVENT = 'majestictab:loose-follow';

const $ = (id) => document.getElementById(id);
const startOf = (b) => b.onNotesX ?? b.visualBounds?.x ?? b.realBounds?.x ?? 0;

let ctx = null;          // { api, lookup, timeline, map, glide, total }
let mark = null;
let shownKey = '';
let raf = 0;
let curRec = null;
let place = null;        // the line of music the marker is in: { parent, top, h, bars }
let drawnY = null;
let holdUntil = 0;
let lastScoreMs = -1;
let offsetMs = 0;        // Earlier / Later: a shift of the estimate, kept until the recording is sought or changes
let offsetRec = '';
let lastT = null;
let lastEst = 0;
let lastEmitTick = -1;
let seekGuardUntil = 0;
let ends = [false, false]; // whether there is a line before / after the one the estimate is in
let active = false;

export const isLooseFollowing = () => active;
/** [a line before, a line after] the current one, for Earlier and Later */
export const nudgeEnds = () => ends;

const emit = () => window.dispatchEvent(new Event(LOOSE_EVENT));

// ---- Context: the score's played bars and beats, rebuilt when the score or its layout changes ----
function context() {
    const api = window.gpApi;
    const lookup = api?.score && getMidiTickLookup(api);
    if (!lookup) return null;
    if (ctx && ctx.api === api && ctx.lookup === lookup) return ctx;
    ctx?.glide.destroy();
    const timeline = buildScoreTimeline(playedBarsFromLookup(lookup), api.score.tempo);
    const map = buildBeatMap(lookup);
    const bars = timeline.bars;
    ctx = { api, lookup, timeline, map, glide: createCursorGlide(api, map), total: bars.length ? bars[bars.length - 1].endMs : 0 };
    shownKey = '';
    lastEligibleCheckAt = 0;
    barBoundsCache = null;
    barBoundsLookup = null;
    api.renderFinished?.on(() => { shownKey = ''; barBoundsCache = null; barBoundsLookup = null; });
    return ctx;
}

function systemIndexOf(api, barIndex) {
    const systems = api.renderer?.boundsLookup?.staffSystems || [];
    return { i: systems.findIndex((sys) => (sys.bars || []).some((b) => b.index === barIndex)), n: systems.length };
}

function systemBars(api, barIndex) {
    for (const sys of api.renderer?.boundsLookup?.staffSystems || []) {
        const bars = (sys.bars || []).map((b) => b.index);
        if (bars.includes(barIndex)) return bars;
    }
    return [barIndex];
}

function ensureMark() {
    if (mark) return mark;
    mark = document.createElement('div');
    mark.className = 'reading-line loose-line';
    mark.hidden = true;
    mark.setAttribute('aria-hidden', 'true');
    const output = $('output');
    (output?.parentElement || document.body).appendChild(mark);
    const hold = () => { holdUntil = performance.now() + 2000; };
    ['wheel', 'touchstart', 'touchmove'].forEach((type) => output?.addEventListener(type, hold, { passive: true }));
    return mark;
}

const durationOf = (rec) => rec.source.durationMs || (rec.kind === 'youtube' && playerState.duration ? playerState.duration * 1000 : null);

// ---- The loop ----
function eligible() {
    if (!window.gpApi?.score || midiSynthActive || getAudioSyncSession()) return null;
    const body = document.body;
    if (!$('mobileYtToggleBtn')?.classList.contains('active-audio-mode')) return null;
    if (body.classList.contains('library-view-active') || body.classList.contains('sync-mode')) return null;
    const rec = getActiveRecording();
    if (!rec || rec.kind === 'embedded' || (rec.kind === 'youtube' && isJamGuestFollowing())) return null;
    if (loadRecord(getSongKey(), rec.media)?.points?.length) return null;
    return durationOf(rec) ? rec : null;
}

function stop() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (mark) mark.hidden = true;
    curRec = null;
    place = null;
    drawnY = null;
    scrollPos = null;
    scrollSettling = false;
    shownKey = '';
    lastEligibleCheckAt = 0;
    if (document.body.classList.contains('loose-follow')) document.body.classList.remove('loose-follow');
    if (active) { active = false; emit(); }
}

function tick() {
    const rec = eligible();
    const c = rec && context();
    if (!rec || !c || !c.total) return stop();
    curRec = rec;
    lastEligibleCheckAt = performance.now();
    if (!active) {
        active = true;
        console.warn('[Loose Follow] activated:', JSON.stringify({ kind: rec.kind, mediaId: rec.media?.audioId || rec.media?.videoId || null, diag: diagnoseRecordLoss(getSongKey(), rec.media) }));
        document.body.classList.add('loose-follow');
        emit();
    }
    if (!raf) { ensureMark(); lastAt = 0; raf = requestAnimationFrame(frame); }
}

let lastAt = 0;
let lastEligibleCheckAt = 0;
let scrollPos = null;    // the page's scroll as a fraction: the browser rounds what is written to scrollTop/scrollLeft, which eats a slow glide's small steps
let scrollSettling = false;
let wasHoriz = false;
let barBoundsCache = null;
let barBoundsLookup = null;

function barBoundsMap(api) {
    const lookup = api.renderer?.boundsLookup;
    if (!lookup) return new Map();
    if (barBoundsCache && barBoundsLookup === lookup) return barBoundsCache;
    const map = new Map();
    for (const sys of lookup.staffSystems || []) {
        for (const mb of sys.bars || []) {
            if (map.has(mb.index)) continue;
            const vb = mb.visualBounds || mb.realBounds;
            if (vb && vb.w > 0) map.set(mb.index, { x: vb.x, w: vb.w });
        }
    }
    barBoundsCache = map;
    barBoundsLookup = lookup;
    return map;
}

function playedBarIndexAt(timeline, ms) {
    const bars = timeline.bars;
    let idx = 0;
    for (let i = 0; i < bars.length; i++) {
        if (bars[i].startMs <= ms) idx = i;
        else break;
    }
    return idx;
}

function frame(now) {
    if (getAudioSyncSession()) { stop(); return; }
    if (now - lastEligibleCheckAt >= 500) {
        lastEligibleCheckAt = now;
        if (!eligible()) {
            stop();
            // Points may have become readable without SYNC_CHANGED_EVENT; prompt the follower to re-attach.
            if (loadRecord(getSongKey(), getActiveRecording()?.media)?.points?.length) {
                window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
            }
            return;
        }
    }
    raf = requestAnimationFrame(frame);
    const rec = curRec;
    const c = ctx;
    const output = $('output');
    if (!rec || !c || !output) return;
    const dt = Math.min(0.1, lastAt ? (now - lastAt) / 1000 : 0.016);
    lastAt = now;

    const isHoriz = output.classList.contains('gp-horizontal-mode');
    if (isHoriz !== wasHoriz) {
        wasHoriz = isHoriz;
        shownKey = '';
    lastEligibleCheckAt = 0;
        scrollPos = null;
        scrollSettling = false;
        barBoundsCache = null;
        barBoundsLookup = null;
        drawnY = null;
        place = null;
    }

    const t = rec.source.getTimeMs() || 0;
    const recKey = JSON.stringify(rec.media);
    // A different recording, or a seek (the clock jumps), starts the estimate afresh
    if (recKey !== offsetRec || (lastT != null && Math.abs(t - lastT) > 1500 && performance.now() > seekGuardUntil)) offsetMs = 0;
    offsetRec = recKey;
    lastT = t;
    const scoreMs = Math.min(c.total, Math.max(0, t / durationOf(rec) * c.total + offsetMs));
    lastEst = scoreMs;
    // The bar ruler and the bar readout follow the estimate too
    const estTick = scoreMsToTick(c.timeline, scoreMs);
    if (estTick !== lastEmitTick) { lastEmitTick = estTick; emitEstimatedPosition(estTick); }
    const pos = scoreMsToPosition(c.timeline, scoreMs);
    if (!pos) return;

    const moved = Math.abs(scoreMs - lastScoreMs) > 800;
    lastScoreMs = scoreMs;
    const outR = output.getBoundingClientRect();
    const host = mark.parentElement;
    const hostR = host.getBoundingClientRect();

    if (isHoriz) {
        if (shownKey !== 'h' || !place?.parent?.isConnected) {
            const entry = c.map.bars[0];
            const line = entry && c.glide.locate(entry.startTick);
            if (!line?.from) return;
            c.api.customCursorHandler?.placeBeatCursorNow?.(null, line.from, startOf(line.from));
            const cursor = document.querySelector('.gp-page-cursor-beat') || document.querySelector('.gp-reader-cursor');
            if (!cursor?.parentElement) return;
            place = { parent: cursor.parentElement, top: parseFloat(cursor.style.top) || 0, h: parseFloat(cursor.style.height) || 100, bars: [] };
            shownKey = 'h';
        }
        const idx = playedBarIndexAt(c.timeline, scoreMs);
        const next = [idx > 0, idx < c.timeline.bars.length - 1];
        if (next[0] !== ends[0] || next[1] !== ends[1]) { ends = next; emit(); }

        const bb = barBoundsMap(c.api).get(pos.barIndex);
        if (!bb) return;
        const parentR = place.parent.getBoundingClientRect();
        const x = parentR.left + bb.x + pos.pos * bb.w;
        const y = parentR.top + place.top;
        let xDrawn = x;

        if (performance.now() > holdUntil && (rec.source.isPlaying() || moved || scrollSettling)) {
            const viewW = output.clientWidth;
            const xDoc = x - outR.left + output.scrollLeft;
            const target = followTarget({ lineY: xDoc, viewH: viewW, scrollTop: output.scrollLeft, top: 0.25, bottom: 0.55 });
            if (target != null) {
                const maxScroll = Math.max(0, output.scrollWidth - viewW);
                const clamped = Math.min(maxScroll, target);
                const before = output.scrollLeft;
                const far = Math.abs(clamped - before) > viewW * 1.2 || matchMedia('(prefers-reduced-motion: reduce)').matches;
                if (scrollPos == null || Math.abs(scrollPos - before) > 1.5) scrollPos = before;
                scrollPos = far ? Math.min(maxScroll, Math.max(0, xDoc - viewW * 0.25)) : glide(scrollPos, clamped, dt);
                output.scrollLeft = scrollPos;
                xDrawn = x - (output.scrollLeft - before);
                scrollSettling = !far && Math.abs(clamped - scrollPos) > 0.5;
            } else {
                scrollSettling = false;
            }
        } else {
            scrollSettling = false;
        }
        mark.hidden = false;
        mark.classList.toggle('is-off', xDrawn < outR.left || xDrawn > outR.right);
        mark.style.transform = `translate3d(${xDrawn - hostR.left + host.scrollLeft}px, ${y - hostR.top + host.scrollTop}px, 0)`;
        return;
    }

    const bars = systemBars(c.api, pos.barIndex);
    const key = `${bars[0]}|${pos.occurrence}`;
    if (key !== shownKey || !place?.parent?.isConnected) {
        // Placing the line's first beat turns the page and puts the (hidden) cursor in that line's block: it says where
        // the line is drawn. The marker does not follow the cursor, only borrows its place.
        const entries = c.map.bars.filter((b) => b.barIndex === bars[0]);
        const start = scoreMsToTickIn(c, scoreMs);
        const entry = [...entries].reverse().find((b) => b.startTick <= start) || entries[0];
        const line = entry && c.glide.locate(entry.startTick);
        if (!line?.from) return;
        c.api.customCursorHandler?.placeBeatCursorNow?.(null, line.from, startOf(line.from));
        const cursor = document.querySelector('.gp-page-cursor-beat') || document.querySelector('.gp-reader-cursor');
        if (!cursor?.parentElement) return;
        const from = drawnY;
        place = { parent: cursor.parentElement, top: parseFloat(cursor.style.top) || 0, h: parseFloat(cursor.style.height) || 100, bars };
        const si = systemIndexOf(c.api, pos.barIndex);
        const next = [si.i > 0, si.i >= 0 && si.i < si.n - 1];
        if (next[0] !== ends[0] || next[1] !== ends[1]) { ends = next; emit(); }
        const was = shownKey;
        shownKey = key;
        // The marker eases from where it was to the new line instead of jumping
        if (was && from != null) place.ease = from - lineY(place, pos);
    }
    const y = lineY(place, pos) + (place.ease || 0);
    if (place.ease) place.ease *= Math.exp(-dt / 0.12);
    if (Math.abs(place.ease || 0) < 0.5) place.ease = 0;

    // The page follows the marker the way it follows a text tab's: it roams the upper part of the view, then the page glides
    let yDrawn = y;
    const scrollMode = output.classList.contains('continuous-mode');
    if (scrollMode && performance.now() > holdUntil && (rec.source.isPlaying() || moved || place.ease)) {
        const viewH = output.clientHeight;
        const lineDoc = y - outR.top + output.scrollTop;
        const inset = parseFloat(getComputedStyle(output).paddingTop) || 0; // the phone's top bar floats over the page
        const target = followTarget({ lineY: lineDoc, viewH, scrollTop: output.scrollTop, inset });
        if (target != null) {
            const before = output.scrollTop;
            const far = Math.abs(target - before) > viewH * 1.2 || matchMedia('(prefers-reduced-motion: reduce)').matches;
            // Keep our own fractional position unless something else (the user, a seek) moved the page
            if (scrollPos == null || Math.abs(scrollPos - before) > 1.5) scrollPos = before;
            scrollPos = far ? Math.max(0, lineDoc - inset - (viewH - inset) * 0.2) : glide(scrollPos, target, dt);
            output.scrollTop = scrollPos;
            yDrawn = y - (output.scrollTop - before);
        }
    }
    drawnY = yDrawn;

    // The arrow is drawn to the left of its origin: put the origin at the start of the line so the arrow sits in the paper margin
    const left = place.parent.getBoundingClientRect().left + 22;
    mark.hidden = false;
    mark.classList.toggle('is-off', yDrawn < outR.top || yDrawn > outR.bottom);
    mark.style.transform = `translate3d(${left - hostR.left + host.scrollLeft}px, ${yDrawn - hostR.top + host.scrollTop}px, 0)`;
}

/** Screen y of the marker: down through the line of music by how far through its bars the estimate is. */
function lineY(pl, pos) {
    const i = Math.max(0, pl.bars.indexOf(pos.barIndex));
    const f = Math.min(1, (i + pos.pos) / pl.bars.length);
    return pl.parent.getBoundingClientRect().top + pl.top + f * pl.h;
}

/** Moves the estimate to the start of the next (dir 1) or previous (dir -1) line of music (or 4 bars in horizontal mode). */
export function nudgeLine(dir) {
    const c = ctx;
    if (!c || !curRec) return;
    if ($('output')?.classList.contains('gp-horizontal-mode')) {
        const idx = playedBarIndexAt(c.timeline, lastEst);
        const targetIdx = Math.max(0, Math.min(c.timeline.bars.length - 1, idx + dir * 4));
        if (targetIdx === idx) return;
        const target = c.timeline.bars[targetIdx].startMs;
        offsetMs += target + 1 - lastEst;
        lastEst = target + 1;
        lastScoreMs = -1;
        holdUntil = 0;
        return;
    }
    const systems = c.api.renderer?.boundsLookup?.staffSystems || [];
    const pos = scoreMsToPosition(c.timeline, lastEst);
    const i = systems.findIndex((sys) => (sys.bars || []).some((b) => b.index === pos?.barIndex));
    const first = systems[i + dir]?.bars?.[0]?.index;
    if (i < 0 || first == null) return;
    const starts = c.timeline.bars.filter((b) => b.barIndex === first).map((b) => b.startMs);
    const ahead = starts.filter((ms) => (dir > 0 ? ms > lastEst : ms < lastEst));
    if (!ahead.length) return;
    const target = dir > 0 ? Math.min(...ahead) : Math.max(...ahead);
    offsetMs += target + 1 - lastEst;
    lastEst = target + 1;
    lastScoreMs = -1;
    holdUntil = 0;
}

function scoreMsToTickIn(c, scoreMs) { return scoreMsToTick(c.timeline, scoreMs); }

/**
 * The bar ruler (or a click on the score) was moved to `tick`: the recording goes to where the estimate would put that
 * bar, keeping any Earlier / Later shift, so the score and the ruler stay where they were put and play on from there.
 */
function seekToEstimate(tick) {
    const rec = curRec;
    const c = ctx;
    if (!active || !rec || !c) return;
    const dur = durationOf(rec);
    const target = tickToScoreMs(c.timeline, tick);
    const ms = Math.min(dur, Math.max(0, (target - offsetMs) / c.total * dur));
    seekGuardUntil = performance.now() + 800; // the clock jumps here: it is not a seek that drops the shift
    lastT = ms;
    lastScoreMs = -1;
    holdUntil = 0;
    rec.source.seek(ms);
}

export function initLooseFollow() {
    onUserSeekTick(seekToEstimate);
    [SYNC_CHANGED_EVENT, AUDIO_FILE_SHOWN_EVENT, JAM_BRIDGE_EVENT, 'majestictab:file-loaded'].forEach((type) => {
        window.addEventListener(type, tick);
    });
    onYouTubeEvent(() => tick());
    onTransportEvent(() => tick());
    const observer = new MutationObserver(tick);
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    const mobileBtn = $('mobileYtToggleBtn');
    if (mobileBtn) observer.observe(mobileBtn, { attributes: true, attributeFilter: ['class'] });
    tick();
}
