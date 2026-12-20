// textSync/textSync.js
// A recording (the Original video, an audio file or a MIDI synth source) beside a text or PDF tab. These tabs have no
// bars, so a sync point pins a recording time to a block of a text tab (a line, or a whole staff system) or to a
// page of a PDF. The recording has its own progress strip above the page strip and is NOT synced by default:
// the strip says so, the tab does not follow it, and "Add sync points" starts tap-to-sync (play the recording and tap
// the line or page you hear). Once there are points the tab follows the recording: it scrolls to the line, or turns the page.
//
// Points are stored with the existing sync store (so they back up and sync like any others), under the song key
// a song key of their own (the song and the score file's hash, see anchors.js) so the score follower and editor never see
// them, and so a song's text and PDF tabs keep separate points. The store keeps Music Pack sync points: the page
// in the PDF, or the line of the block's top string row (audioSync/anchors.js). In here a point is
// { barIndex: unit, occurrence: 0, pos: 0, timeMs } where unit is the block number (text) or the index of the page among
// the pages the tab shows, which is what the tab is drawn and followed by.
//
// Repeats: points are ordered by time, not by position, so a point that names an earlier unit than the one before it is a
// jump back (a repeat sign, a D.S., a second verse on the first page). Tapping an earlier page or line while the
// recording plays is how one is made; the strip marks those points and the Edit list names them.

import { reportMapping } from '../audioSync/mapRow.js';
import { jamYouTubeControl, onYouTubeEvent } from '../soundPlayer.js';
import { playerState, getSongKey } from '../songState.js';
import { createYouTubeSource } from '../audioSync/mediaSource.js';
import { getLocalRecording } from '../audioSync/audioFilePlayer.js';
import { getRealAudioActiveSource } from '../audioSync/realAudioController.js';
import { synthPlayerState, isSynthPlaying, playPauseSynth, pauseSynthPlayer, seekSynthPercent, getAudioLatencyMs } from '../gpProcessor/gpPlayer.js';
import { midiSynthActive } from '../classtab/midiSynth.js';
import { loadRecord, saveRecord, isSyncSharedFromOriginal, setSyncSharedFromOriginal } from '../audioSync/syncStore.js';
import { pdfPlayheadAt, hasPositions, rowSpans, playheadBox } from '../audioSync/pdfPosition.js';
import { unitsToPoints, pointsToUnits, scoreSyncKey, legacyScoreSyncKey, textBlocksOf, claimLegacyRecord } from '../audioSync/anchors.js';
import { sha256 } from '../mpak/core/index.js';
import { getScrubState, applyScrubValue } from '../utils/pageScrubber.js';
import { attachPillCursor } from '../utils/readerCursorShape.js';
import { makeId } from '../audioSync/syncEdit.js';
import { showToast } from '../utils/toast.js';
import { positionAt, barProgressAt, unitProgressAt, rankOf, backJumps, followTarget, glide } from './readingLine.js';
import { createGlide, lineNeedsTurn, isLastLine, turnMs, easeSoft } from '../utils/pagedScroll.js';
import { countFor, createTurnMark } from '../utils/turnCount.js';
import { textState } from '../textProcessor/textHandler.js';
import { setUnitElements } from '../utils/pageScrubber.js';
import { forgetAutoPace, autoSource, setAutoScrollAvailable, setAutoTotal, resetAutoScroll, buildAutoPoints, getAutoPace, setAutoUnit, UNIT_MS, PDF_PAGE_MS } from '../utils/autoScroll.js';
import { setFreeClickSource, forgetFreeClick } from '../utils/freeClick.js';

const $ = (id) => document.getElementById(id);

// --- Recordings -------------------------------------------------------------------------------------------------------

let _ytSource = null;
const getYtSource = () => (_ytSource || (_ytSource = createYouTubeSource(jamYouTubeControl, onYouTubeEvent)));
const midiSource = {
    kind: 'midi',
    id: 'midi',
    get durationMs() { return synthPlayerState.endTime || null; },
    getTimeMs: () => synthPlayerState.currentTime || 0,
    seek(ms) { if (synthPlayerState.endTime > 0) seekSynthPercent(ms / synthPlayerState.endTime); },
    play() { if (!isSynthPlaying()) playPauseSynth(); },
    pause: () => pauseSynthPlayer(),
    isPlaying: () => isSynthPlaying(),
    isBuffering: () => false
};

const autoRec = { source: autoSource, label: 'Auto-scroll', media: { kind: 'auto' } };

const durationOf = (rec) => rec.source.durationMs || (rec.source.kind === 'youtube' && playerState.duration ? playerState.duration * 1000 : null);

let stickyKind = null; // the recording last played, kept while nothing is playing

/** The recording in use, as { source, media, label }, or null: what is playing, else the last one used, else the dock's choice. */
// Synth counts as the selected sound only while its button is there to choose it. A text or PDF tab with no MIDI has the
// Original button alone, but the hidden Synth button keeps its class until the first Play, which kept the recording bar
// away after a recording was attached. "There" is the inline display the app sets (soundSwitch.js reads it the same way):
// the dock buttons are always hidden by CSS now that the Sound panel holds the switch, so their layout says nothing.
function synthSelected() {
    const btn = $('mobileSynthToggleBtn');
    return Boolean(btn?.classList.contains('active-audio-mode') && btn.style.display !== 'none');
}

function activeRecording(file) {
    const midi = midiSynthActive
        ? { source: midiSource, label: 'MIDI', media: { kind: 'local', audioId: `midi_${file.librarySongId || file.name}`, name: 'MIDI', durationMs: null, fingerprint: '' } }
        : null;
    const ytSrc = getYtSource();
    const yt = ytSrc.id ? { source: ytSrc, label: 'Video', media: { kind: 'youtube', videoId: ytSrc.id } } : null;
    const l = getLocalRecording();
    const local = l ? { source: l.source, label: 'Audio file', media: l.media } : null;
    // The dock's choice leads: with Synth selected the MIDI file is the recording, and with Original selected it is not,
    // however recently it played (a sticky MIDI pick would keep its progress bar up after the switch).
    const synthMode = synthSelected();
    if (synthMode && midi) return midi;
    const all = { midi: synthMode || !(yt || local) ? midi : null, yt, local };
    const playing = Object.keys(all).find((k) => all[k] && all[k].source.isPlaying());
    if (playing) stickyKind = playing;
    if (stickyKind && all[stickyKind]) return all[stickyKind];
    const preferLocal = getRealAudioActiveSource() === 'local';
    const originalMode = $('mobileYtToggleBtn')?.classList.contains('active-audio-mode');
    return (preferLocal ? local : yt) || (preferLocal ? yt : local) || (originalMode ? null : midi);
}

// --- Tab units: what a point names ------------------------------------------------------------------------------------

const isText = (f) => /\.txt$/i.test(f?.name || '');
const isPdf = (f) => /\.pdf$/i.test(f?.name || '');

export function initTextSync({ getConfig, getCurrentFile }) {
    const output = $('output');
    const pageStrip = $('pageStrip');
    if (!output || !pageStrip) return;

    const strip = document.createElement('aside');
    strip.id = 'recordingStrip';
    strip.className = 'rec-strip';
    strip.hidden = true;
    strip.setAttribute('aria-label', 'Recording');
    strip.innerHTML = `
      <span class="rec-time" aria-hidden="true">0:00</span>
      <div class="rec-track" role="slider" tabindex="0" aria-label="Recording position">
        <span class="rec-marks"></span><i class="rec-fill"></i><i class="rec-head"></i>
      </div>
      <span class="rec-status" role="status"></span>
      <span class="rec-actions"></span>
      <div class="rec-points" hidden></div>`;
    pageStrip.before(strip);
    const timeEl = strip.querySelector('.rec-time');
    const track = strip.querySelector('.rec-track');
    const fill = strip.querySelector('.rec-fill');
    const marksEl = strip.querySelector('.rec-marks');
    const head = strip.querySelector('.rec-head');
    const statusEl = strip.querySelector('.rec-status');
    const actionsEl = strip.querySelector('.rec-actions');
    const pointsEl = strip.querySelector('.rec-points');

    let rec = null;
    let points = [];
    let tapping = false;
    let lastTapText = '';
    let history = []; // ids of points added this session, for Undo
    let lastUnit = null;
    let drawnKey = '';
    let clearArmed = false;
    let listOpen = false;
    let clearTimer = 0;

    // The open tab as the store knows it: the hash of its file, which names its points, and for text the blocks of its own
    // bytes, which turn a line into a unit. Both come from the file itself, so they cannot belong to another tab.
    const tabInfo = new WeakMap();
    let tab = null;
    let tabLoadingFor = null;
    function tabOf(file) {
        if (!tabInfo.has(file)) {
            tabInfo.set(file, (async () => {
                const bytes = new Uint8Array(await file.arrayBuffer());
                return { hash: await sha256(bytes), blocks: isText(file) ? textBlocksOf(bytes) : [] };
            })());
        }
        return tabInfo.get(file);
    }
    const textKey = () => (tab ? scoreSyncKey(getSongKey(), tab.hash) : null);
    const unitWord = () => (isPdf(getCurrentFile()) ? 'page' : 'line');
    const latency = () => getAudioLatencyMs() || 0;

    const anchorKind = () => (isPdf(getCurrentFile()) ? 'pdf' : 'text');
    const anchorCtx = () => ({ firstPage: Number(getCurrentFile()?.startPage) || 1, blocks: tab?.blocks || [] });

    /** The stored points of the recording as units, or [] when there are none or they are for the other kind of tab. */
    function savedUnits() {
        const key = textKey();
        if (!key) return [];
        const stored = loadRecord(key, rec.media) || claimLegacyRecord(getSongKey(), rec.media, key, anchorKind(), anchorCtx());
        if (!stored) return [];
        return stored.anchorType === anchorKind() ? pointsToUnits(stored.points, stored.anchorType, anchorCtx()) : [];
    }

    function readPoints() {
        if (!rec) { points = []; return; }
        if (rec.source === autoSource) {
            // Nothing to follow: lay the points evenly over the lines (or pages) at the steady pace
            setAutoUnit(isPdf(getCurrentFile()));
            const built = buildAutoPoints(unitIds(), isPdf(getCurrentFile()) ? PDF_PAGE_MS : UNIT_MS);
            points = built.points;
            setAutoTotal(built.total);
            return;
        }
        const saved = savedUnits();
        if (saved.length > 0 && !saved.every((p) => p.source === 'auto')) {
            points = saved;
        } else if (rec.source === midiSource && isText(getCurrentFile()) && textState.alignment?.points?.length) {
            points = [...textState.alignment.points];
        } else {
            points = saved;
        }
    }
    function writePoints(next) {
        points = [...next].sort((a, b) => a.timeMs - b.timeMs);
        const key = textKey();
        if (key) saveRecord(key, rec.media, unitsToPoints(points, anchorKind(), anchorCtx()), undefined, undefined, anchorKind());
    }
    function resetAutoPoints() {
        if (!rec) return;
        const key = textKey();
        if (key) saveRecord(key, rec.media, [], undefined, undefined, anchorKind());
        readPoints();
        history = [];
        lastTapText = 'Reset to automatic alignment';
        drawn(true);
    }

    // -- Going to a unit

    function blockEl(unit) {
        return output.querySelector(`[data-block="${unit}"]`);
    }
    function markCurrent(unit) {
        output.querySelectorAll('.ts-current').forEach((n) => n.classList.remove('ts-current'));
        if (unit != null && isText(getCurrentFile())) blockEl(unit)?.classList.add('ts-current');
    }
    function goToUnit(unit) {
        const cfg = getConfig();
        const file = getCurrentFile();
        const state = getScrubState(cfg);
        if (!state) return;
        if (isText(file)) {
            if (state.continuous) {
                const el = blockEl(unit);
                if (el) {
                    const out = output.getBoundingClientRect();
                    const r = el.getBoundingClientRect();
                    if (r.top < out.top + out.height * 0.1 || r.bottom > out.top + out.height * 0.85) {
                        output.scrollTo({ top: output.scrollTop + r.top - out.top - out.height * 0.2, behavior: 'smooth' });
                    }
                }
            } else {
                const idx = cfg.textState.pages.findIndex((p) => p.querySelector(`[data-block="${unit}"]`));
                if (idx >= 0 && !(idx >= state.value && idx < state.value + state.perView)) {
                    applyScrubValue(cfg, state, Math.max(state.min, Math.min(state.max, idx - (idx % state.perView))));
                }
            }
        } else if (isPdf(file)) {
            const canvas = cfg.condensedCanvases?.[unit];
            if (!canvas) return;
            if (state.continuous) {
                canvas.scrollIntoView({ behavior: 'smooth', block: 'start' });
            } else {
                const idx = cfg.getPages().findIndex((p) => p.some((it) => it.canvas === canvas));
                if (idx >= 0 && !(idx >= state.value && idx < state.value + state.perView)) {
                    const onePage = (cfg.getPageStep?.() ?? state.perView) === 1;
                    const forward = idx >= state.value + state.perView;
                    const target = (onePage === forward) ? idx - state.perView + 1 : idx;
                    applyScrubValue(cfg, state, Math.max(state.min, Math.min(state.max, target)));
                }
            }
        }
    }

    /** The unit under a tap. Text: the block. PDF: the page (the half of a two-page spread that was tapped). */
    function unitAtTap(e) {
        const file = getCurrentFile();
        if (isText(file)) {
            const b = e.target.closest?.('[data-block]');
            return b ? Number(b.dataset.block) : null;
        }
        const cfg = getConfig();
        const state = getScrubState(cfg);
        if (!state || !cfg.condensedCanvases?.length) return null;
        if (state.continuous) {
            const hit = document.elementsFromPoint(e.clientX, e.clientY).find((n) => cfg.condensedCanvases.includes(n));
            const i = hit ? cfg.condensedCanvases.indexOf(hit) : -1;
            return i >= 0 ? i : null;
        }
        const r = output.getBoundingClientRect();
        const second = state.perView > 1 && e.clientX > r.left + r.width / 2 ? 1 : 0;
        const item = cfg.getPages()[state.value + second]?.[0];
        const i = item ? cfg.condensedCanvases.indexOf(item.canvas) : -1;
        return i >= 0 ? i : null;
    }

    // -- Tap to sync

    function onTap(e) {
        if (!tapping && rec && isText(getCurrentFile())) {
            const barEl = e.target.closest?.('.ts-bar');
            if (barEl) {
                const vIdx = Number(barEl.dataset.visualBar);
                const bIdx = Number(barEl.dataset.block);
                const bOff = Number(barEl.dataset.barOffset || 0);
                const matchPt = points.find((p) => p.barIndex === bIdx && (p.barOffset || 0) === bOff)
                    || points.find((p) => p.visualBarIndex === vIdx);
                const vb = textState.alignment?.visualBars?.[vIdx];
                const targetMs = matchPt ? matchPt.timeMs : vb?.startMs;
                if (typeof targetMs === 'number') {
                    holdUntil = 0;
                    rec.source.seek(Math.max(0, targetMs + 1 + latency()));
                    ensureFrame();
                }
            }
            return;
        }
        if (!tapping || !rec) return;
        // Controls inside the output (links, buttons) keep working; everything else is a tap
        const unit = unitAtTap(e);
        e.preventDefault();
        e.stopPropagation();
        if (unit == null) return;
        // The first tap marks where the song starts: that unit at 0:00, wherever the recording is now. A song seldom
        // begins on the first line or page, so the reading line waits there from the moment the recording plays.
        const isStart = !points.length;
        const timeMs = isStart ? 0 : Math.max(0, Math.round(rec.source.getTimeMs() - latency()));
        const point = { id: makeId(), barIndex: unit, occurrence: 0, pos: 0, timeMs, source: 'tap' };
        // A tap within half a second of an older point replaces it
        writePoints([...points.filter((p) => Math.abs(p.timeMs - timeMs) > 500), point]);
        history.push(point.id);
        const ids = unitIds();
        const before = [...points].reverse().find((p) => p.timeMs < timeMs && ids.indexOf(p.barIndex) >= 0);
        const goesBack = !isStart && before && ids.indexOf(unit) < ids.indexOf(before.barIndex);
        if (isStart) lastTapText = `Start set. Now tap each ${unitWord()} as you hear it`;
        else if (goesBack) lastTapText = `Back to ${unitLabel(unit, ids)} at ${fmtTime(timeMs)}`;
        else lastTapText = isPdf(getCurrentFile()) ? `Page ${unit + 1} at ${fmtTime(timeMs)}` : `Pinned at ${fmtTime(timeMs)}`;
        markCurrent(unit);
        drawn(true);
    }
    output.addEventListener('click', onTap, true);

    function startTapping() {
        if (!rec) return;
        tapping = true;
        history = [];
        lastTapText = '';
        output.classList.add('ts-tapping');
        drawn(true);
        showToast(points.length ? `Play the recording, then tap each ${unitWord()} as you hear it.` : `First tap the ${unitWord()} where the song starts, then play and tap each one as you hear it.`, 'info', 5000);
    }
    function stopTapping() {
        tapping = false;
        output.classList.remove('ts-tapping');
        output.querySelectorAll('.ts-pinned').forEach((n) => n.classList.remove('ts-pinned'));
        markCurrent(null);
        lastUnit = null;
        listOpen = false;
        drawn(true);
    }
    function undo() {
        const id = history.pop();
        if (!id) return;
        writePoints(points.filter((p) => p.id !== id));
        lastTapText = 'Removed the last point';
        drawn(true);
    }
    function clearAll() {
        if (!points.length) return;
        // Two presses, no native dialog: the first arms the button, a second within 4 s removes the points
        if (!clearArmed) {
            clearArmed = true;
            clearTimeout(clearTimer);
            clearTimer = setTimeout(() => { clearArmed = false; drawn(true); }, 4000);
            drawn(true);
            return;
        }
        clearArmed = false;
        clearTimeout(clearTimer);
        history = [];
        writePoints([]);
        lastTapText = '';
        drawn(true);
    }

    actionsEl.addEventListener('click', (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'done') stopTapping();
        else if (act === 'undo') undo();
        else if (act === 'clear') clearAll();
        else if (act === 'reset-auto') resetAutoPoints();
        else if (act === 'points') { listOpen = !listOpen; drawn(true); }
    });
    pointsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-point]');
        if (!btn || !rec) return;
        const p = points.find((q) => q.id === btn.dataset.point);
        if (!p) return;
        if (btn.dataset.do === 'remove') {
            history = history.filter((id) => id !== p.id);
            writePoints(points.filter((q) => q.id !== p.id));
            lastTapText = 'Removed a point';
        } else {
            rec.source.seek(Math.max(0, p.timeMs + latency()));
        }
        drawn(true);
    });

    // -- Strip

    function fmtTime(ms) {
        const total = Math.max(0, Math.floor((ms || 0) / 1000));
        return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    }

    /** The words a text block starts with, found even when its page is not the one on screen. */
    function blockText(unit) {
        const roots = getConfig().textState?.pages?.length ? getConfig().textState.pages : [output];
        for (const r of roots) {
            const el = r.querySelector?.(`[data-block="${unit}"]`);
            if (el) return el.textContent.replace(/\s+/g, ' ').trim();
        }
        return '';
    }

    /** What a point names, in the player's terms: "Page 3" for a PDF, the first words of the line for a text tab. Block
     *  numbers count blocks the player never sees (a title, blank lines), so they are not shown. */
    function unitLabel(unit, ids = unitIds()) {
        const r = ids.indexOf(unit);
        if (isPdf(getCurrentFile())) return `Page ${r >= 0 ? r + 1 : '?'}`;
        const text = blockText(unit);
        if (!text) return r >= 0 ? `Line ${r + 1}` : 'Line';
        return `\u201c${text.length > 26 ? `${text.slice(0, 26).trimEnd()}\u2026` : text}\u201d`;
    }

    /** The map state and the way into tapping are the Sound panel's Mapping row (mapRow.js); tapping's controls are the bar's. */
    function reportState(isAuto, backs) {
        if (!rec || rec.source === autoSource || tapping) { reportMapping('text', null); return; }
        const word = isAuto ? 'Auto-mapped' : 'Mapped';
        const repeats = backs.size ? ` · ${backs.size} ${backs.size === 1 ? 'repeat' : 'repeats'}` : '';
        reportMapping('text', points.length ? { state: `${word}${repeats}`, run: startTapping } : {
            state: 'Not mapped',
            hint: `The ${rec.label?.toLowerCase() || 'recording'} plays on its own. The tab won't follow it until you add map points.`,
            unmapped: true,
            run: startTapping
        });
    }

    /** Rebuilds the status text, actions and tick marks. `force` redraws even when nothing seems to have changed. */
    function drawn(force = false) {
        const isAuto = points.length > 0 && points.every((p) => p.source === 'auto');
        const canResetAuto = rec?.source === midiSource && isText(getCurrentFile()) && Boolean(textState.alignment?.points?.length) && !isAuto;
        const key = `${clearArmed}|${rec?.label}|${points.length}|${isAuto}|${canResetAuto}|${tapping}|${listOpen}|${lastTapText}|${durationOf(rec || { source: {} })}`;
        if (!force && key === drawnKey) return;
        drawnKey = key;
        strip.classList.toggle('is-synced', points.length > 0);
        strip.classList.toggle('is-tapping', tapping);
        const word = unitWord();
        const ids = points.length ? unitIds() : [];
        const backs = backJumps(points, ids);
        if (tapping) {
            statusEl.textContent = lastTapText || (points.length ? `Tap the ${word} you hear` : `Tap the ${word} where the song starts`);
            actionsEl.innerHTML = `<button type="button" class="ct-text" data-act="points" aria-expanded="${listOpen}" ${points.length ? '' : 'disabled'}>Points</button>`
                + (canResetAuto ? '<button type="button" class="ct-text" data-act="reset-auto">Reset to auto</button>' : '')
                + `<button type="button" class="ct-text" data-act="undo" ${history.length ? '' : 'disabled'}>Undo</button>`
                + `<button type="button" class="ct-text" data-act="clear" ${points.length ? '' : 'disabled'}>${clearArmed ? 'Press again to clear' : 'Clear'}</button>`
                + '<button type="button" class="ct-text rec-done" data-act="done">Done</button>';
        } else {
            statusEl.textContent = '';
            statusEl.removeAttribute('title');
            actionsEl.replaceChildren();
        }
        reportState(isAuto, backs);
        // Tick marks where the tab is pinned to the recording
        const dur = rec && durationOf(rec);
        marksEl.replaceChildren();
        if (dur) {
            // At most one tick per 4px of track, so many points do not paint it solid; a repeat jump always shows
            const width = (strip.querySelector('.rec-track')?.clientWidth) || 160;
            let lastPx = -Infinity;
            for (const p of [...points].sort((a, b) => a.timeMs - b.timeMs)) {
                const px = Math.min(1, p.timeMs / dur) * width;
                if (px - lastPx < 4 && !backs.has(p.id)) continue;
                lastPx = px;
                const t = document.createElement('i');
                t.style.left = `${Math.min(100, (p.timeMs / dur) * 100)}%`;
                if (backs.has(p.id)) t.className = 'is-back';
                marksEl.appendChild(t);
            }
        }
        // The Edit list: when each point lands, where it puts the reader, and which ones are repeats
        const showList = tapping && listOpen && points.length > 0;
        pointsEl.hidden = !showList;
        pointsEl.replaceChildren();
        if (showList) {
            for (const p of points) {
                const row = document.createElement('div');
                row.className = 'rec-point';
                const where = ids.indexOf(p.barIndex) >= 0 ? unitLabel(p.barIndex, ids) : `A ${word} that is gone`;
                row.innerHTML = '<button type="button" class="ct-text rec-point-go" data-do="seek"></button><span class="rec-point-note"></span>'
                    + '<button type="button" class="ct-text" data-do="remove">Remove</button>';
                const go = row.querySelector('.rec-point-go');
                go.textContent = `${fmtTime(p.timeMs)} · ${where}`;
                go.setAttribute('aria-label', `Play from ${fmtTime(p.timeMs)}, ${where}`);
                row.querySelector('.rec-point-note').textContent = backs.has(p.id) ? 'Repeat' : '';
                for (const b of row.querySelectorAll('button')) b.dataset.point = p.id;
                row.querySelector('[data-do="remove"]').setAttribute('aria-label', `Remove the point at ${fmtTime(p.timeMs)}`);
                pointsEl.appendChild(row);
            }
        }
    }

    function seekFromPointer(e) {
        if (!rec) return;
        const dur = durationOf(rec);
        if (!dur) return;
        const r = track.getBoundingClientRect();
        rec.source.seek(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * dur);
    }
    let dragging = false;
    track.addEventListener('pointerdown', (e) => { dragging = true; track.setPointerCapture(e.pointerId); seekFromPointer(e); });
    track.addEventListener('pointermove', (e) => { if (dragging) seekFromPointer(e); });
    track.addEventListener('pointerup', () => { dragging = false; });
    track.addEventListener('pointercancel', () => { dragging = false; });
    track.addEventListener('keydown', (e) => {
        if (!rec) return;
        const step = { ArrowLeft: -5000, ArrowRight: 5000, ArrowDown: -5000, ArrowUp: 5000 }[e.key];
        if (step) { e.preventDefault(); rec.source.seek(Math.max(0, rec.source.getTimeMs() + step)); }
    });

    // -- The reading line
    // A marker at the left edge of the tab that glides down at the pace the sync points imply, so the reader sees where
    // the app thinks the recording is and how soon the page will scroll or turn. Page mode: it sweeps the page and the
    // page turns as it reaches the bottom. Scroll mode: it roams the upper part of the screen, and once it passes 60%
    // of the way down the page glides so it stays there.

    const line = document.createElement('div');
    line.className = 'reading-line';
    line.hidden = true;
    line.setAttribute('aria-hidden', 'true');
        const lineHost = output.parentElement || document.body;
    lineHost.appendChild(line);

    // Under the arrow, when the cursor is in the last staff the page keeps: the seconds left before the page turns (3, 2, 1)
    // and an arrow for the way, so the turn is seen coming
    const turnMark = createTurnMark('reading-line-turn');
    line.appendChild(turnMark.el);

    // A PDF whose sync points name positions on the page also gets a vertical playhead at the place the recording is at
    const pdfCursor = document.createElement('div');
    pdfCursor.className = 'pdf-cursor';
    pdfCursor.hidden = true;
    pdfCursor.setAttribute('aria-hidden', 'true');
    lineHost.appendChild(pdfCursor);
    let spanCache = { points: null, spans: null };
    const rowSpansOf = () => {
        if (spanCache.points !== points) spanCache = { points, spans: rowSpans(points) };
        return spanCache.spans;
    };

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let raf = 0;
    let rawLast = -1;
    let clockT = 0;
    let clockAt = 0;
    let lastFrameAt = 0;
    let lastFlipAt = 0;
    const pageGlide = createGlide();
    let holdUntil = 0; // the reader took over (scrolled, turned the page, dragged the strip): the tab stops following for a moment
    let unitCache = { key: null, ids: [] };
    let lastFollowKey = '';
    let lastRibbonKey = ''; // paused, the ribbon follows only when the cursor moved (a seek), so the reader can pan freely
    let followSettling = false; // a glide that a seek started is still running
    let frozenY = null; // the page coordinate the marker is held at while a repeat is about to turn the page back up
    let smoothY = null; // where the left-edge marker is drawn, in page coordinates, so it can glide over the jumps between staves

    const hold = () => { holdUntil = performance.now() + 3500; pageGlide.cancel(); };
    output.addEventListener('wheel', hold, { passive: true });
    output.addEventListener('touchmove', hold, { passive: true });
    output.addEventListener('pointerdown', (e) => {
        if (!e.target.closest?.('.ts-bar')) hold();
    }, true);
    pageStrip.addEventListener('pointerdown', hold, true);
    document.getElementById('navButtons')?.addEventListener('pointerdown', hold, true);
    document.addEventListener('keydown', (e) => {
        const tag = e.target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
        const isHoriz = isText(getCurrentFile()) && textState.hasSystems && textState.layoutMode === 'horizontal';
        if (isHoriz && rec && points.length && !tapping && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
            e.preventDefault();
            const dir = e.key === 'ArrowRight' ? 1 : -1;
            const sorted = [...points].sort((a, b) => a.timeMs - b.timeMs);
            const curMs = Math.max(0, (rec.source.getTimeMs() || 0) - latency());
            let curIdx = 0;
            for (let i = 0; i < sorted.length; i++) {
                if (sorted[i].timeMs <= curMs + 40) curIdx = i;
                else break;
            }
            let targetIdx = curIdx;
            if (e.shiftKey) {
                const vBars = textState.alignment?.visualBars || [];
                let found = -1;
                for (let i = curIdx + dir; i >= 0 && i < sorted.length; i += dir) {
                    const vb = vBars[sorted[i].visualBarIndex];
                    if (vb && (vb.doubleBar || vb.repeatStart || vb.repeatEnd)) {
                        found = i;
                        break;
                    }
                }
                targetIdx = found >= 0 ? found : Math.max(0, Math.min(sorted.length - 1, curIdx + dir * 4));
            } else {
                targetIdx = Math.max(0, Math.min(sorted.length - 1, curIdx + dir));
            }
            const targetPt = sorted[targetIdx];
            if (targetPt) {
                holdUntil = 0;
                rec.source.seek(Math.max(0, targetPt.timeMs + 1 + latency()));
                ensureFrame();
            }
            return;
        }
        if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) hold();
    }, true);

    /** Every unit of the open tab in reading order: text block numbers, or PDF canvas indexes. */
    function unitIds() {
        const cfg = getConfig();
        if (isPdf(getCurrentFile())) {
            const n = cfg.condensedCanvases?.length || 0;
            if (unitCache.key !== `pdf${n}`) unitCache = { key: `pdf${n}`, ids: Array.from({ length: n }, (_, i) => i) };
            return unitCache.ids;
        }
        const pages = cfg.textState?.pages;
        const key = pages?.length ? pages : output.firstElementChild;
        if (unitCache.key !== key) {
            const roots = pages?.length ? pages : [output];
            const ids = [];
            const seen = new Set();
            for (const r of roots) {
                r.querySelectorAll('[data-block]').forEach((b) => {
                    const num = Number(b.dataset.block);
                    if (!seen.has(num)) {
                        seen.add(num);
                        ids.push(num);
                    }
                });
            }
            unitCache = { key, ids };
        }
        return unitCache.ids;
    }

    // The page strip's scroll ruler puts a notch at each of these
    setUnitElements(() => {
        const pdf = isPdf(getCurrentFile());
        return unitIds().map((id) => (pdf ? getConfig().condensedCanvases?.[id] : blockEl(id))).filter((el) => el && el.isConnected);
    });

    /** The element of a unit when it is on screen now, else null. */
    function unitEl(id) {
        if (id == null) return null;
        if (isPdf(getCurrentFile())) {
            const c = getConfig().condensedCanvases?.[id];
            return c && c.isConnected && output.contains(c) ? c : null;
        }
        return blockEl(id);
    }

    function hideLine() {
        smoothY = null;
        frozenY = null;
        turnMark.show(0);
        line.classList.add('is-off');
        if (!line.hidden && !line._hiding) {
            line._hiding = setTimeout(() => { line.hidden = true; line._hiding = 0; }, 160);
        }
        output.querySelectorAll('.ts-bar-cursor:not([hidden])').forEach((c) => { c.hidden = true; });
        pdfCursor.hidden = true;
    }

    let autoHeld = false;
    /** Put the auto-scroll clock at what the reader has on screen (the first line or page showing, or the ribbon's offset). */
    function resyncAutoToView() {
        const total = autoSource.durationMs || 0;
        const sc = output.querySelector('.txt-ribbon-scroll');
        if (sc && textState.layoutMode === 'horizontal') {
            const max = Math.max(1, sc.scrollWidth - sc.clientWidth);
            autoSource.seek((sc.scrollLeft / max) * total);
            return;
        }
        const ids = unitIds();
        const top = output.getBoundingClientRect().top;
        const unitMs = isPdf(getCurrentFile()) ? PDF_PAGE_MS : UNIT_MS;
        for (let i = 0; i < ids.length; i++) {
            const el = unitEl(ids[i]);
            if (el && el.getBoundingClientRect().bottom > top + 8) { autoSource.seek(i * unitMs); return; }
        }
    }

    // The first staff of the tab: the only one whose lead-in is skipped at the start
    function isFirstSystemBlock(unitId) {
        const blocks = textState.blocks;
        if (!blocks) return false;
        for (const k of Object.keys(blocks)) {
            if (blocks[k]?.kind === 'system') return String(k) === String(unitId);
        }
        return false;
    }

    function ensureFrame() {
        if (!raf) raf = requestAnimationFrame(frame);
    }

    function frame(now) {
        raf = 0;
        if (!rec || tapping || !points.length) { hideLine(); return; }
        const dt = Math.min(0.1, (now - lastFrameAt) / 1000 || 0.016);
        lastFrameAt = now;

        // The recording's clock is polled; between polls it is carried forward so the line moves smoothly
        const raw = rec.source.getTimeMs() || 0;
        if (raw !== rawLast) { rawLast = raw; clockT = raw; clockAt = now; }
        const playing = rec.source.isPlaying() && !rec.source.isBuffering?.();
        const t = playing ? clockT + Math.min(1000, now - clockAt) : raw;

        const ids = unitIds();
        const dur = durationOf(rec);
        const isAuto = rec.source === autoSource;
        const effTime = t - (isAuto ? 0 : latency());

        // The reader scrolled or turned the page while auto-scroll ran: when the hold ends, carry on from what they see
        if (isAuto) {
            if (now <= holdUntil) { autoHeld = true; } else if (autoHeld) { autoHeld = false; resyncAutoToView(); ensureFrame(); return; }
        }

        // Horizontal Ribbon mode: pan `.txt-ribbon-scroll` so the active bar glides past the stationary 25% playhead
        if (isText(getCurrentFile()) && textState.hasSystems && textState.layoutMode === 'horizontal') {
            hideLine();
            if (isAuto) {
                // No bars to follow: the whole ribbon passes the playhead over the tab's length
                const sc = output.querySelector('.txt-ribbon-scroll');
                const rk = `a|${Math.round(t / 50)}`;
                const rMoved = rk !== lastRibbonKey;
                lastRibbonKey = rk;
                if (sc && now > holdUntil && (playing || rMoved)) sc.scrollLeft = dur ? Math.min(1, t / dur) * Math.max(0, sc.scrollWidth - sc.clientWidth) : 0;
                if (playing) ensureFrame();
                return;
            }
            const prog = barProgressAt(points, ids, effTime, dur);
            const scrollEl = output.querySelector('.txt-ribbon-scroll');
            if (!prog || !scrollEl) {
                if (playing) ensureFrame();
                return;
            }
            const barEl = scrollEl.querySelector(`.ts-bar[data-block="${prog.unitId}"][data-bar-offset="${prog.barOffset}"]`)
                || (prog.visualBarIndex != null ? scrollEl.querySelector(`.ts-bar[data-visual-bar="${prog.visualBarIndex}"]`) : null)
                || scrollEl.querySelector(`.ts-bar[data-block="${prog.unitId}"]`);
            if (!barEl) {
                if (playing) ensureFrame();
                return;
            }
            scrollEl.querySelectorAll('.ts-bar.is-active-bar').forEach((b) => {
                if (b !== barEl) b.classList.remove('is-active-bar');
            });
            barEl.classList.add('is-active-bar');

            let settling = false;
            const rk = `${prog.unitId}|${prog.barOffset}|${Math.round(prog.barFrac * 50)}`;
            const rMoved = rk !== lastRibbonKey;
            lastRibbonKey = rk;
            if (now > holdUntil && (playing || rMoved || followSettling)) {
                const scrollR = scrollEl.getBoundingClientRect();
                const barR = barEl.getBoundingClientRect();
                const barLeftInTrack = (barR.left - scrollR.left) + scrollEl.scrollLeft;
                const playheadX = scrollEl.clientWidth * 0.25;
                const targetLeft = Math.max(0, barLeftInTrack + barR.width * prog.barFrac - playheadX);
                const before = scrollEl.scrollLeft;
                const isJump = !playing || reduceMotion.matches || Math.abs(targetLeft - before) > scrollEl.clientWidth * 0.65;
                scrollEl.scrollLeft = isJump ? targetLeft : glide(before, targetLeft, dt, 0.12);
                settling = Math.abs(targetLeft - scrollEl.scrollLeft) > 0.5;
            }
            followSettling = settling;
            if (playing || settling) ensureFrame();
            return;
        }

        const pos = positionAt(points, ids, effTime, dur);
        if (pos == null) { hideLine(); return; }
        // A PDF with positions: the playhead says which page and where on it. Without them the page-level pace below is used.
        const place = isPdf(getCurrentFile()) && hasPositions(points) ? pdfPlayheadAt(points, effTime) : null;
        const placed = place && Number.isFinite(place.x) ? place : null;
        const k = placed ? Math.min(ids.length - 1, Math.max(0, ids.indexOf(placed.unit))) : Math.min(ids.length - 1, Math.floor(pos));
        const f = Math.min(1, pos - k);
        const cfg = getConfig();
        const pageMode = !!(cfg.pageModeChecked || cfg.pageModeRadio?.checked);
        let el = unitEl(ids[k]);

        // Page mode: the unit is on another page, so turn to it. The reader's own page turns win for a moment.
        if (!el && pageMode && now > holdUntil && now - lastFlipAt > 250) {
            lastFlipAt = now;
            goToUnit(ids[k]);
            el = unitEl(ids[k]);
        }
        if (!el) { hideLine(); if (playing) ensureFrame(); return; }

        // Intra-system bar cursor for vertical and page modes (only for synced audio/MIDI, not auto-scroll)
        let showBarCursor = false;
        if (!isAuto && isText(getCurrentFile()) && textState.hasSystems) {
            const prog = barProgressAt(points, ids, effTime, dur);
            const activeCursor = el.querySelector?.('.ts-bar-cursor');
            output.querySelectorAll('.ts-bar-cursor:not([hidden])').forEach((c) => {
                if (c !== activeCursor) c.hidden = true;
            });
            if (activeCursor && prog) {
                showBarCursor = true;
                const sysBlock = textState.blocks?.[prog.unitId];
                const trimCols = sysBlock?.trimCols ?? 2;
                const maxCols = Number(el.dataset.maxCols) || 0;
                attachPillCursor(activeCursor); // the page and scroll views hold clones, which lost their drawing
                activeCursor.hidden = false;
                // At the start the cursor waits on the first fret number of the tab, not on the string names or the dashes before it
                let colFrac = prog.colFrac;
                if (isFirstSystemBlock(prog.unitId)) {
                    const bars = sysBlock?.bars || [];
                    const firstCol = bars.reduce((m, b) => Math.min(m, b.noteOnsets?.[0]?.col ?? Infinity), Infinity);
                    const lastCol = bars.length ? bars[bars.length - 1].colEnd : 0;
                    if (Number.isFinite(firstCol) && lastCol > trimCols) colFrac = Math.max(colFrac, (firstCol - trimCols) / (lastCol - trimCols));
                }
                // A column's position is its left edge; the cursor is centred on `left`, so it sits half a character in
                activeCursor.style.left = maxCols > trimCols
                    ? `calc(${trimCols}ch + ${maxCols - trimCols}ch * ${colFrac.toFixed(4)} + 0.5ch)`
                    : `calc(${trimCols}ch + (100% - ${trimCols}ch) * ${colFrac.toFixed(4)} + 0.5ch)`;
            }
        } else {
            output.querySelectorAll('.ts-bar-cursor:not([hidden])').forEach((c) => { c.hidden = true; });
        }

        const r = el.getBoundingClientRect();
        const nextEl = unitEl(ids[k + 1]);
        const nr = nextEl?.getBoundingClientRect();
        // Toward the next unit when it sits below in the same column; otherwise through this unit alone
        let y = nr && nr.top > r.top + 1 && Math.abs(nr.left - r.left) < 12
            ? r.top + (nr.top - r.top) * f
            : r.top + r.height * f;
        // A text tab of staves: the marker shows time, so it runs at an even pace from the first point of the staff to the first
        // point of the next one (down the staff and over the gap), not from bar to bar
        if (isText(getCurrentFile()) && textState.hasSystems && !placed) {
            const up = unitProgressAt(points, ids, effTime, dur);
            const ur = up && unitEl(ids[up.unitIndex])?.getBoundingClientRect();
            if (ur) {
                const un = up.forward ? unitEl(ids[up.unitIndex + 1])?.getBoundingClientRect() : null;
                y = un && un.top > ur.top + 1 && Math.abs(un.left - ur.left) < 12
                    ? ur.top + (un.top - ur.top) * up.frac
                    : ur.top + ur.height * up.frac;
            }
        }
        let box = null;
        if (placed && el.height) {
            box = playheadBox(el, r.height, placed.y, rowSpansOf().get(placed.unit));
            y = r.top + box.y;
        }

        const outR = output.getBoundingClientRect();
        let settling = false;
        let lastOnPage = false;
        // Paused, the view stays where the reader left it; it follows only when the cursor moved (a seek) or a glide is finishing
        const followKey = `${ids[k]}|${Math.round(f * 50)}`;
        const cursorMoved = followKey !== lastFollowKey;
        lastFollowKey = followKey;
        if (!pageMode && now > holdUntil && (playing || cursorMoved || followSettling)) {
            const viewH = output.clientHeight;
            // Paged follow: a unit that fits a page stays still while the line travels it; entering one that runs past the
            // bottom turns the page with one quick glide that puts it at the top. Taller units keep the old gliding follow.
            const dockRoom = Math.min(parseFloat(getComputedStyle(output).paddingBottom) || 0, viewH * 0.25);
            // On the phone the top bar floats over the page: the output pads its top by the bar's height, so a unit put at the
            // output's top edge would sit under the bar
            const topInset = parseFloat(getComputedStyle(output).paddingTop) || 0;
            const usable = { usableTop: topInset, usableBottom: viewH - dockRoom };
            const unitView = { top: r.top - outR.top, bottom: r.bottom - outR.top };
            const paged = !placed && (pageGlide.active || (r.height <= (usable.usableBottom - usable.usableTop) * 0.8));
            // Read-ahead: with room for this unit and the next one below it, the next one is always fully in view, so the
            // page turns when the cursor enters a unit whose successor would not fit
            const below = (rect) => (rect && rect.top > r.top + 1 && Math.abs(rect.left - r.left) < 12) ? rect : null;
            const nextR = below(nr);
            const nextView = nextR ? { top: nextR.top - outR.top, bottom: nextR.bottom - outR.top } : null;
            const readAhead = Boolean(nextView) && (nextView.bottom - unitView.top) <= usable.usableBottom - usable.usableTop - 12;
            const reach = readAhead ? nextView.bottom : unitView.bottom;
            if (paged) {
                const before = output.scrollTop;
                const maxScroll = Math.max(0, output.scrollHeight - viewH);
                if (!pageGlide.active && (playing || cursorMoved) && lineNeedsTurn({ top: unitView.top, bottom: reach, ...usable, maxFrac: 10 })) {
                    const to = Math.max(0, Math.min(maxScroll, before + unitView.top - topInset - 12));
                    if (Math.abs(to - before) > 1) {
                        if (!playing || reduceMotion.matches || Math.abs(to - before) > viewH * 1.2) output.scrollTop = to;
                        else pageGlide.start(before, to, now, turnMs(to - before), easeSoft);
                    }
                }
                const v = pageGlide.step(now);
                if (v != null) output.scrollTop = v;
                y -= output.scrollTop - before;
                settling = pageGlide.active;
                // The staff after the one in view does not fit: the page turns when the cursor enters the next staff
                const after = output.scrollTop - before;
                if (playing && !pageGlide.active && nextR) {
                    const afterEl = readAhead ? unitEl(ids[k + 2]) : unitEl(ids[k + 1]);
                    const ar = afterEl?.getBoundingClientRect();
                    lastOnPage = Boolean(ar) && isLastLine({ bottom: reach - after, nextBottom: ar.bottom - outR.top - after, usableBottom: usable.usableBottom });
                }
            } else {
                pageGlide.cancel();
                const lineY = y - outR.top + output.scrollTop;
                const inset = parseFloat(getComputedStyle(output).paddingTop) || 0;
                let target = followTarget({ lineY, viewH, scrollTop: output.scrollTop, inset });
                if (target != null) {
                    // With reduced motion the page moves in one step, putting the line near the top, instead of gliding
                    if (reduceMotion.matches) target = Math.max(0, lineY - inset - (viewH - inset) * 0.2);
                    const before = output.scrollTop;
                    output.scrollTop = reduceMotion.matches ? target : glide(before, target, dt);
                    y -= output.scrollTop - before;
                    settling = Math.abs(target - output.scrollTop) > 0.5;
                }
            }
        }
        followSettling = settling; // only the page's own glide, not the marker's
        // The seconds until the cursor enters the next staff, which is when the page turns; and, for a repeat that goes back to
        // a staff that is out of view, the seconds until the page turns back up
        let turnCount = 0;
        let turnBack = false;
        if (playing && isText(getCurrentFile()) && textState.hasSystems) {
            const nextPoint = points.find((p) => p.timeMs > effTime && rankOf(ids, p.barIndex) !== k);
            const nextRank = nextPoint ? rankOf(ids, nextPoint.barIndex) : -1;
            const secs = nextPoint ? Math.ceil((nextPoint.timeMs - effTime) / 1000 / (rec.source.getRate?.() || 1)) : 0;
            if (countFor(secs)) {
                if (lastOnPage && nextRank > k) turnCount = secs;
                else if (!pageMode && nextRank >= 0 && nextRank < k) {
                    const tr = unitEl(ids[nextRank])?.getBoundingClientRect();
                    if (tr && (tr.top < outR.top || tr.bottom > outR.bottom)) { turnCount = secs; turnBack = true; }
                }
            }
        }
        turnMark.show(turnCount, turnBack);

        // The sync points move the marker from one staff to the next in a step (it stays in a staff until the next one starts,
        // and the lines between are skipped), so it glides over the step instead of jumping. The cursor over the notes (box) does
        // not glide: when it wraps to the next staff it has to be at the end of one and the start of the next in consecutive frames
        {
            const docY = y - outR.top + output.scrollTop;
            // Going back up: from 2 on the marker stays where it is until the page has turned and the cursor is back
            if (turnBack && turnCount <= 2) {
                if (frozenY == null) frozenY = smoothY ?? docY;
                smoothY = frozenY;
            } else if (frozenY != null) frozenY = null;
            if (frozenY != null) { /* held */ }
            else if (box || smoothY == null || !playing || reduceMotion.matches || Math.abs(docY - smoothY) > output.clientHeight) smoothY = docY;
            else smoothY = glide(smoothY, docY, dt, 0.12);
            if (smoothY !== docY && frozenY == null) settling = true;
            y += smoothY - docY;
        }

        const hostR = lineHost.getBoundingClientRect();
        const visible = y >= outR.top && y <= outR.bottom;
        line.hidden = !!box; // the PDF playhead replaces the left-edge marker
        // When a cursor is on the notes, hide the side triangle while keeping the host element for the 3-2-1 turn countdown
        line.classList.toggle('is-cursor-active', showBarCursor);
        if (line._hiding) { clearTimeout(line._hiding); line._hiding = 0; }
        line.classList.toggle('is-off', !visible);
        line.style.transform = `translate3d(${r.left - hostR.left + lineHost.scrollLeft}px, ${y - hostR.top + lineHost.scrollTop}px, 0)`;
        if (box) {
            pdfCursor.hidden = false;
            attachPillCursor(pdfCursor);
            pdfCursor.classList.toggle('is-off', !visible);
            pdfCursor.style.height = `${box.h}px`;
            pdfCursor.style.transform = `translate3d(${r.left - hostR.left + lineHost.scrollLeft + placed.x * r.width}px, ${y - box.h / 2 - hostR.top + lineHost.scrollTop}px, 0)`;
        } else {
            pdfCursor.hidden = true;
        }

        if (playing || settling) ensureFrame();
    }

    // -- The loop: show the strip, move the progress, and keep the reading line going when there are some points

    let lastFileRef = null;
    let autoSig = '';
    function tick() {
        const file = getCurrentFile();
        const eligible = (isText(file) || isPdf(file)) && !document.body.classList.contains('library-view-active');
        if (file !== lastFileRef) {
            lastFileRef = file;
            stickyKind = null;
            tab = null;
            tabLoadingFor = null;
            if (tapping) stopTapping();
            lastUnit = null;
            drawnKey = '';
            resetAutoScroll();
            forgetAutoPace();
            forgetFreeClick();
            autoSig = '';
            markCurrent(null);
        }
        if (eligible && !tab && tabLoadingFor !== file) {
            tabLoadingFor = file;
            tabOf(file).then((info) => {
                if (getCurrentFile() !== file) return;
                tab = info;
                // the song's share option moves to the tab's own key with its points
                try {
                    const own = textKey();
                    if (own && isSyncSharedFromOriginal(legacyScoreSyncKey(getSongKey())) && !isSyncSharedFromOriginal(own)) setSyncSharedFromOriginal(own, true);
                } catch { /* optional */ }
                readPoints();
                drawn(true);
            }).catch((e) => console.warn('[textSync] could not read the tab:', e));
        }
        let next = eligible ? activeRecording(file) : null;
        // With Synth selected, a video or audio file is not what plays, so it gets no recording bar and the page strip stays
        if (next && next.source !== midiSource && synthSelected()) next = null;
        // Sound off acts as if the tab had no sound at all: no MIDI bar, the page strip and the auto-scroll pace instead
        if (document.body.classList.contains('sound-off')) next = null;
        // No sound and nothing to follow: Play scrolls the tab at a pace of its own
        if (eligible && !next && tab) next = autoRec;
        setAutoScrollAvailable(next === autoRec, textKey() || '');
        // Every transport here except the MIDI file's own (which brings its clicks) gets the free click
        const freeSrc = next && next.source !== midiSource ? next.source : null;
        setFreeClickSource(freeSrc, textKey() || '', freeSrc === autoSource ? getAutoPace : () => freeSrc?.getRate?.() || 1);
        if (rec?.source === autoSource && next?.source !== autoSource) autoSource.pause();
        const sameMedia = next && rec && next.source === rec.source && JSON.stringify(next.media) === JSON.stringify(rec.media);
        if (!sameMedia) {
            if (tapping) stopTapping();
            rec = next;
            lastUnit = null;
            readPoints();
            drawn(true);
        }
        // The recording bar is for audio that is not synced to the tab: once it has map points the ruler (page strip) is its
        // progress, as the bar ruler is on a Guitar Pro tab. Tapping keeps it, since its controls live there.
        const showStrip = Boolean(rec) && rec.source !== autoSource && (points.length === 0 || tapping);
        // Under auto-scroll the left-edge marker waits for Play: it is not drawn until the clock has started (it stays through a pause)
        document.body.classList.toggle('auto-follow', Boolean(rec) && rec.source === autoSource && !rec.source.isPlaying() && !(rec.source.getTimeMs() > 0));
        strip.hidden = !showStrip;
        document.body.classList.toggle('rec-strip-on', showStrip);
        if (!rec) { hideLine(); return; }
        if (rec.source === autoSource) {
            // The lines (or pages) can change under it: a version, another layout, a page cut again
            const ids = unitIds();
            const sig = `${isPdf(file)}|${ids.length}|${ids[0]}|${ids[ids.length - 1]}`;
            if (sig !== autoSig) { autoSig = sig; readPoints(); }
        }
        // Keep the strip directly above the page strip, wherever that strip is currently placed
        if (strip.nextElementSibling !== pageStrip) pageStrip.before(strip);
        const t = rec.source.getTimeMs() || 0;
        const dur = durationOf(rec);
        timeEl.textContent = dur ? `${fmtTime(t)} / ${fmtTime(dur)}` : fmtTime(t);
        const frac = dur ? Math.min(1, t / dur) : 0;
        fill.style.transform = `scaleX(${frac})`;
        if (head) head.style.left = `${frac * 100}%`;
        drawn();
        // The reading line shows where the recording puts the reader, and the tab follows it (see frame below)
        if (points.length && !tapping) ensureFrame(); else hideLine();
        if (tapping) {
            // The lines already pinned show while tapping, so the user sees what is left
            // and lines whose point was cleared or undone stop showing
            const pinned = new Set(points.map((p) => String(p.barIndex)));
            output.querySelectorAll('.ts-pinned').forEach((n) => { if (!pinned.has(n.dataset.block)) n.classList.remove('ts-pinned'); });
            for (const p of points) blockEl(p.barIndex)?.classList.add('ts-pinned');
        }
    }
    setInterval(tick, 150);
    window.addEventListener('audiosync:changed', () => { readPoints(); drawn(true); });
    window.addEventListener('majestictab:txt-aligned', () => {
        unitCache = { key: null, ids: [] };
        readPoints();
        drawn(true);
        if (points.length && !tapping) ensureFrame();
    });
    window.addEventListener('majestictab:txt-version-changed', () => {
        unitCache = { key: null, ids: [] };
        drawn(true);
        if (points.length && !tapping) ensureFrame();
    });
    tick();
}
