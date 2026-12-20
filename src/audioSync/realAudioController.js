// realAudioController.js
// Coordinates the consolidated "Real Audio" mode, unifying YouTube and Local Audio under a single dock button.
// Manages:
//   - Track slot: 'original', 'backing' or 'solo' (both YouTube and Local Audio have slots)
//   - Audio source: 'youtube' vs 'local' (selectable per slot, defaulting to 'youtube')
//   - Dynamic dock icon: bi-youtube vs bi-file-earmark-music
//   - Shared speed control: 0.5x, 0.75x, 1x, 1.25x across both engines
//   - Delegating transport actions (play/pause, rewind, availability) to the active engine

import { keyStorage } from '../folderLibraryPlayer.js';
import { isPathKey } from '../folderLibraryPlayer.js';
import { applySyncedDefaults, renderSyncedVideos, getVideoInfo, jamYouTubeControl, onYouTubeEvent, isYouTubeAvailable, isYouTubePlaying, playPauseYouTube, pauseYouTube, rewindYouTube10Seconds, setYouTubePlaybackRate, setYouTubeTrackMode, showYouTubeSource, getVideoChoices } from '../soundPlayer.js';
import { getSongKey, playerState } from '../songState.js';
import {
    isAudioFileAvailable, isAudioFilePlaying, playPauseAudioFile, pauseAudioFile,
    rewindAudioFile10Seconds, setAudioFileRate, setAudioFileSlot, carryStemSetToSlot, renderAudioFile, renderAudioFileList, getLocalRecording, openAudioSource, prepareAudioFile
} from './audioFilePlayer.js';
import { createYouTubeSource } from './mediaSource.js';
import { watchSourceForLockScreen } from './lockScreenSource.js';
import { closeSheet } from '../ytSheet.js';
import { preferredSlot, rememberLastSlot, setEmbeddedAudioCheck } from './libraryAudio.js';
import { setActiveAudioMode, updateGlobalAudioControls } from '../utils/navigationUtils.js';
import { loadRecord, SYNC_CHANGED_EVENT, setSlotMediaResolver, setStemParentResolver } from './syncStore.js';
import { getRecordingMeta, listRecordingMeta } from './recordingMeta.js';
import { SLOTS, isSlot } from './slots.js';
import { soloStemLead } from './stemSet.js';
import { pinLeadIn } from './leadIn.js';
import { getInstrumentMode } from '../utils/tuningUtils.js';
import { shouldCountInForBar } from '../metronome/practiceDefaults.js';
import { buildTimelineModel } from './timelineModel.js';
import { playedBarsFromLookup, buildScoreTimeline } from './scorePositions.js';
import { syncFit } from './pointCheck.js';
import {
    getMidiTickLookup, synthPlayerState, ensureClickContextRunning, scheduleCountInClicks, pauseSynthPlayer, clearSynthHighlights, isSynthPlaying, onTransportEvent, followSeekToBar, interceptTransport
} from '../gpProcessor/gpPlayer.js';
import { startAudioSync, stopAudioSync, getAudioSyncSession } from './audioSyncController.js';

const SLOT_SOURCE_KEY = (songKey, slot) => `real_audio_source_${encodeURIComponent(String(songKey).toLowerCase())}_${slot}`;

const state = {
    slot: 'original',   // 'original' | 'backing' | 'solo'
    rate: 1,            // playback speed multiplier
    initialized: false
};

const embedded = {
    score: null,
    source: null,
    points: [],
    loading: null,
    playGen: 0
};

const $ = (id) => document.getElementById(id);

/**
 * Returns the preferred source for the given slot ('youtube' or 'local').
 * Defaults to 'youtube' initially for any fresh song/slot.
 */
/** True when the open Guitar Pro file carries its own audio track (an Original source, not part of the Synth). */
export function hasEmbeddedAudio() {
    return Boolean(synthPlayerState.audioSyncAvailable);
}

/**
 * The audio in the open Guitar Pro file as a recording to split into stems (stemSplit.js): its bytes and the file's sync
 * points, or null.
 */
export function embeddedMix() {
    const score = window.gpApi?.score;
    const raw = score?.backingTrack?.rawAudioFile;
    if (!hasEmbeddedAudio() || !raw?.byteLength) return null;
    return {
        embedded: true,
        id: `embedded:${getSongKey()}`,
        name: score.title || 'Song',
        // Copied only when a split reads it: the offers ask for this often
        data: { arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) },
        points: getEmbeddedSyncPoints(score)
    };
}

/** Sync points stored inside the Guitar Pro file (`exportFlatSyncPoints`), shaped like a saved sync record's points. */
export function getEmbeddedSyncPoints(score = window.gpApi?.score) {
    try {
        return pinLeadIn(score, (score?.exportFlatSyncPoints?.() || []).map((p) => ({
            id: `e_${p.barIndex}_${p.barOccurence}_${Math.round(p.barPosition * 1000)}`,
            barIndex: p.barIndex,
            occurrence: p.barOccurence,
            pos: p.barPosition,
            timeMs: Math.max(0, p.millisecondOffset),
            source: 'auto'
        })));
    } catch { return []; }
}

function destroyEmbeddedSource() {
    embedded.playGen++;
    if (embedded.source) {
        if (getAudioSyncSession()?.source === embedded.source) stopAudioSync();
        embedded.source.destroy();
        embedded.source = null;
    }
    embedded.score = null;
    embedded.points = [];
    embedded.loading = null;
}

function syncEmbeddedFollower(kind = 'idle', originalSelected = $('ytToggleBtn')?.classList.contains('active-audio-mode')) {
    const session = getAudioSyncSession();
    const mine = Boolean(session && embedded.source && session.source === embedded.source);
    const wanted = Boolean(originalSelected)
        && getRealAudioActiveSource() === 'embedded'
        && Boolean(embedded.source)
        && embedded.points.length > 0
        && !isSynthPlaying();
    if (!wanted) {
        if (mine) stopAudioSync();
        return;
    }
    if (mine) {
        session.setPoints(embedded.points);
        return;
    }
    if (kind === 'stop') return;
    startAudioSync({ source: embedded.source, points: embedded.points, alignToCursor: true });
}

function ensureEmbeddedSource() {
    const score = window.gpApi?.score;
    const raw = score?.backingTrack?.rawAudioFile;
    if (!raw?.byteLength) {
        destroyEmbeddedSource();
        return Promise.resolve(false);
    }
    if (embedded.source && embedded.score === score) return Promise.resolve(true);
    if (embedded.score && embedded.score !== score) destroyEmbeddedSource();
    embedded.loading ||= (async () => {
        embedded.score = score;
        embedded.points = getEmbeddedSyncPoints(score);
        const data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        const source = await openAudioSource({ id: 'embedded', name: 'In the file', type: 'audio/mpeg', data, durationMs: null });
        if (!source || window.gpApi?.score !== score) {
            source?.destroy();
            return false;
        }
        embedded.source = source;
        watchSourceForLockScreen(source);
        source.setRate(state.rate);
        source.on((e) => {
            if (e.type === 'state') {
                updateGlobalAudioControls();
                syncEmbeddedFollower(e.playing ? 'play' : 'stop');
            }
        });
        syncEmbeddedFollower('idle');
        updateGlobalAudioControls();
        return true;
    })().finally(() => { embedded.loading = null; });
    return embedded.loading;
}

/**
 * Part of opening a song: resolves once its recording on this device (a file, a stem set or the score's own audio) can
 * play, so Play works as soon as the loading card goes. `onWait` is called only when there is something to wait for.
 */
export async function prepareRealAudio(onWait) {
    try {
        const source = getRealAudioActiveSource();
        if (source === 'local') await prepareAudioFile(onWait);
        else if (source === 'embedded') {
            onWait?.();
            await ensureEmbeddedSource();
        }
    } catch (e) {
        console.warn('[Real Audio] could not prepare the sound:', e);
    }
}

export function getSlotSource(slot = state.slot) {
    const songKey = getSongKey();
    if (!songKey) return 'youtube';
    const embedded = slot === 'original' && hasEmbeddedAudio();
    try {
        const val = keyStorage.getItem(SLOT_SOURCE_KEY(songKey, slot));
        if (val === 'local' || val === 'youtube') return val;
        if (val === 'embedded' && embedded) return val;
        // Nothing chosen yet: a local audio file attached to the slot wins over a YouTube video
        const key = encodeURIComponent(String(songKey).toLowerCase());
        const localFile = keyStorage.getItem(`audio_file_${key}_${slot}`)
            || (slot === 'original' && keyStorage.getItem(`audio_file_last_${key}`));
        const video = keyStorage.getItem(`yt_track_${key}_${slot}`);
        // The file's own audio is the recording unless a video is attached. It also comes before a file pointer left under the
        // song's name with no source chosen (the file itself may be gone). A folder library song's pointer is the recording
        // song.json selects, so that one stays ahead.
        if (embedded && !video && !(localFile && isPathKey(songKey))) return 'embedded';
        if (localFile) return 'local';
        // Backing and Solo with nothing of their own play the song's stem set, when that has the guitar as a part
        if (slot !== 'original' && !video && soloStemLead(songKey, getInstrumentMode())) return 'local';
    } catch { /* optional */ }
    return 'youtube';
}

/**
 * The file's embedded audio is decoded and followed through `startAudioSync` (just like a local audio file) while
 * Original is the selected sound and its source is "In the file"; the Synth, or any other source, turns it off.
 * `originalSelected` is passed by the caller that just changed the sound.
 */
export function applyEmbeddedAudioMode(originalSelected = $('ytToggleBtn')?.classList.contains('active-audio-mode')) {
    if (!hasEmbeddedAudio()) {
        destroyEmbeddedSource();
        return;
    }
    const wanted = Boolean(originalSelected) && getRealAudioActiveSource() === 'embedded';
    if (!wanted) {
        embedded.playGen++;
        embedded.source?.pause();
        syncEmbeddedFollower('stop', false);
        return;
    }
    if (embedded.source && embedded.score === window.gpApi?.score) {
        syncEmbeddedFollower('idle', true);
    } else {
        ensureEmbeddedSource();
    }
}

/**
 * Stores the preferred source for the given slot.
 */
export function setSlotSource(source, slot = state.slot) {
    const songKey = getSongKey();
    if (!songKey) return;
    try {
        keyStorage.setItem(SLOT_SOURCE_KEY(songKey, slot), source);
    } catch { /* optional */ }
}

export function getRealAudioActiveSource() {
    return getSlotSource(state.slot);
}

/**
 * Update the dock buttons (#ytToggleBtn and #mobileYtToggleBtn) to reflect the active source and slot.
 */
export function updateRealAudioDockIcon() {
    const activeSource = getRealAudioActiveSource();
    const isLocal = activeSource === 'local';
    const isEmbedded = activeSource === 'embedded';
    const slotLabel = { original: 'original song', backing: 'backing track', solo: 'solo' }[state.slot];
    const attached = isEmbedded || Boolean(getMediaForSlot(state.slot));

    const desktopBtn = $('ytToggleBtn');
    const mobileBtn = $('mobileYtToggleBtn');
    const badgeIcon = $('realAudioBadgeIcon');
    const titleEl = $('realAudioPanelTitle');

    const iconClass = (isLocal || isEmbedded) ? 'bi-file-earmark-music' : 'bi-youtube';
    const titleText = attached
        ? `Original audio: ${isEmbedded ? 'in the file' : isLocal ? 'local file' : 'YouTube'} (${slotLabel})`
        : 'Original audio, not set up';

    for (const btn of [desktopBtn, mobileBtn]) {
        if (!btn) continue;
        btn.title = titleText;
        btn.setAttribute('aria-label', titleText);
        btn.classList.toggle('btn-source-local', isLocal || isEmbedded);
        btn.classList.toggle('btn-source-youtube', !isLocal && !isEmbedded);
        const icon = btn.querySelector('i');
        if (icon) {
            icon.className = iconClass;
        }
    }

    if (badgeIcon) {
        badgeIcon.className = `${iconClass} ${isLocal ? '' : 'text-danger'}`;
    }
    if (titleEl) {
        titleEl.textContent = 'Original';
    }
}

/**
 * Apply playback speed to both YouTube and Local Audio engines, and update UI pills.
 */
/** The speed of the recording that is playing, as a multiplier (1 = normal). */
export function getRealAudioRate() {
    return state.rate;
}

export function setRealAudioRate(rate) {
    state.rate = rate;
    setYouTubePlaybackRate(rate);
    setAudioFileRate(rate);
    embedded.source?.setRate(rate);

    document.querySelectorAll('#realAudioRates [data-rate]').forEach((b) => {
        b.classList.toggle('active', Math.abs(Number(b.dataset.rate) - rate) < 0.01);
    });
}

/**
 * Switch the visible content inside the consolidated panel between YouTube and Local Audio views.
 */
function getScoreTimeline() {
    try {
        const api = window.gpApi || window.gpState?.canvases?.[0]?.api;
        if (!api) return null;
        const lookup = getMidiTickLookup(api);
        const played = playedBarsFromLookup(lookup);
        return played.length ? buildScoreTimeline(played) : null;
    } catch {
        return null;
    }
}

function getMediaForSlot(slot) {
    const songKey = getSongKey();
    if (!songKey) return null;
    const src = getSlotSource(slot);
    if (src === 'local') {
        const slotFileKey = `audio_file_${encodeURIComponent(songKey.toLowerCase())}_${slot}`;
        let fileId = null;
        try { fileId = keyStorage.getItem(slotFileKey); } catch {}
        if (!fileId && slot === 'original') {
            try { fileId = keyStorage.getItem(`audio_file_last_${encodeURIComponent(songKey.toLowerCase())}`); } catch {}
        }
        if (!fileId && slot !== 'original') fileId = soloStemLead(songKey, getInstrumentMode());
        if (fileId) return { kind: 'local', audioId: fileId };
        return null;
    } else {
        const ytKey = `yt_track_${encodeURIComponent(songKey.toLowerCase())}_${slot}`;
        let videoId = null;
        try { videoId = keyStorage.getItem(ytKey); } catch {}
        if (videoId) return { kind: 'youtube', videoId };
        return null;
    }
}

// Built on first use: soundPlayer.js imports this file, so its exports are not ready while this one loads
let ytSource = null;

/** The YouTube video as a source, also watched for the platform media controls like every other sound. */
function ensureYouTubeSource() {
    if (!ytSource) {
        ytSource = createYouTubeSource(jamYouTubeControl, onYouTubeEvent);
        watchSourceForLockScreen(ytSource);
    }
    return ytSource;
}

/**
 * The recording the Original button plays now, as `{ source, media, kind }`, or null when the slot has nothing loaded.
 * The media descriptor is the one the sync points are stored under.
 */
/** The media attached to the Original slot (YouTube, local file, or audio in the file), even when its player is not loaded yet; null when none. */
/** What a slot plays now, whichever slot is active: `{ kind: 'embedded' }`, `{ kind: 'local', audioId }`, `{ kind: 'youtube', videoId }` or null. */
export function slotSelection(slot) {
    if (slot === 'original' && getSlotSource('original') === 'embedded') return { kind: 'embedded' };
    return getMediaForSlot(slot);
}

/** Is there a recording the Backing part could play: its own file or video, a listed video, a backing-role file, or a stem set. */
export function hasBacking() {
    const songKey = getSongKey();
    if (!songKey) return false;
    return Boolean(getMediaForSlot('backing')) || getVideoChoices('backing').length > 0
        || Object.values(listRecordingMeta(songKey)).some((m) => m?.role === 'backing');
}

/** Is there anything the Guitars (Bass) part could play: a recording of its own, a recording with the solo role, or a stem set with the instrument as a part. */
export function hasSolo() {
    const songKey = getSongKey();
    if (!songKey) return false;
    return state.slot === 'solo' || Boolean(getMediaForSlot('solo')) || getVideoChoices('solo').length > 0
        || Object.values(listRecordingMeta(songKey)).some((m) => m?.role === 'solo');
}

/** 'original', 'backing' or 'solo': the slot the Sound panel and the dock follow. */
export const getActiveSlot = () => state.slot;

export function getActiveMedia() {
    if (state.slot === 'original' && getSlotSource('original') === 'embedded') return { kind: 'embedded' };
    return getMediaForSlot(state.slot);
}

export function getActiveRecording() {
    if (getRealAudioActiveSource() === 'embedded') {
        return embedded.source ? { source: embedded.source, media: { kind: 'embedded' }, kind: 'embedded' } : null;
    }
    const expected = getMediaForSlot(state.slot);
    if (!expected) return null;
    if (getRealAudioActiveSource() === 'local') {
        const local = getLocalRecording();
        return local && local.media?.audioId === expected.audioId ? { ...local, kind: 'local' } : null;
    }
    ensureYouTubeSource();
    return ytSource.id && ytSource.id === expected.videoId ? { source: ytSource, media: { kind: 'youtube', videoId: ytSource.id }, kind: 'youtube' } : null;
}

setEmbeddedAudioCheck(hasEmbeddedAudio);

setSlotMediaResolver(() => Object.fromEntries(SLOTS.map((slot) => [slot, getMediaForSlot(slot)])));
// A stem a pack saved without sync points of its own (its points equal the lead stem's) plays with its parent's. The sync
// key is the song key, or `score:<sha256>:<song key>` / `text:<song key>`; the recording meta is kept under the song key.
setStemParentResolver((syncKey, media) => {
    const songKey = String(syncKey).replace(/^score:[^:]*:/, '').replace(/^text:/, '');
    // A stem names its parent (`stemOf`); the lead of a split set, which has the stems' points kept under the mix, names it as `splitFrom`
    const meta = getRecordingMeta(songKey, media);
    const parent = meta?.stemOf || (meta?.stemsComplete === true ? meta?.splitFrom : null);
    if (!parent) return null;
    if (parent.startsWith('yt_')) return { kind: 'youtube', videoId: parent.slice(3) };
    if (parent.startsWith('local_')) return { kind: 'local', audioId: parent.slice(6) };
    return null;
});

export function updateRecordingSlots() {
    const songKey = getSongKey();
    const timeline = getScoreTimeline();

    updateRealAudioDockIcon();
    // Update the slot rows
    SLOTS.forEach(slot => {
        const id = slot.charAt(0).toUpperCase() + slot.slice(1);
        const row = $(`slotRow${id}`);
        const srcLine = $(`slotSource${id}`);
        const chip = $(`slotChip${id}`);
        if (!row || !srcLine || !chip) return;

        row.setAttribute('aria-checked', state.slot === slot ? 'true' : 'false');

        if (slot === 'original' && getSlotSource(slot) === 'embedded') {
            srcLine.textContent = 'Guitar Pro file · audio stored in the file';
            chip.className = 'chip ok';
            chip.textContent = 'Mapped';
            return;
        }

        const media = getMediaForSlot(slot);
        if (!media) {
            srcLine.textContent = { original: 'No original recording attached', backing: 'No backing track attached', solo: `No ${getInstrumentMode() === 'bass' ? 'bass' : 'guitar'} recording attached` }[slot];
            chip.className = 'chip';
            chip.textContent = 'Not mapped';
            return;
        }

        const rec = songKey ? loadRecord(songKey, media) : null;
        const srcType = media.kind === 'youtube' ? 'YouTube' : 'This device';
        const found = media.kind === 'youtube' ? getVideoInfo(media.videoId) : null;
        const title = found?.title || playerState.title || (media.kind === 'youtube' ? 'YouTube Video' : 'Audio File');
        srcLine.textContent = found?.author ? `${srcType} · ${title} · ${found.author}` : `${srcType} · ${title}`;

        if (!rec || !rec.points?.length) {
            chip.className = 'chip';
            chip.textContent = 'Not mapped';
        } else if (timeline) {
            const view = buildTimelineModel({ timeline, points: rec.points, axis: 'bars' });
            const fit = rec.anchorType === 'bar' ? syncFit(timeline, rec.points) : null;
            chip.title = fit ? fit.text : '';
            if (fit?.flagged) {
                chip.className = 'chip warn';
                chip.textContent = 'Check map';
            } else if (view.gaps.length === 0) {
                chip.className = 'chip ok';
                chip.textContent = 'Mapped';
            } else {
                chip.className = 'chip warn';
                chip.textContent = 'Partly mapped';
            }
        } else {
            chip.className = 'chip ok';
            chip.textContent = 'Mapped';
        }
    });
}

/** The audio stored in the Guitar Pro file is a row in the same list as the files and videos (Original only). */
function renderEmbeddedRow(selected) {
    const host = $('recEmbeddedList');
    if (!host) return;
    const available = hasEmbeddedAudio() && state.slot === 'original';
    host.hidden = !available;
    if (!available) { host.replaceChildren(); return; }
    const row = document.createElement('div');
    row.className = 'vrow';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', selected ? 'true' : 'false');
    const rd = document.createElement('span'); rd.className = 'rd'; rd.setAttribute('aria-hidden', 'true');
    const t = document.createElement('span'); t.className = 't';
    const b = document.createElement('b'); b.textContent = 'Song audio';
    const sub = document.createElement('span'); sub.textContent = 'From the Guitar Pro file · Mapped';
    t.append(b, sub);
    btn.append(rd, t);
    btn.addEventListener('click', () => switchRealAudioSource('embedded'));
    row.append(btn);
    host.replaceChildren(row);
}

export function updateRealAudioPanelView() {
    const activeSource = getRealAudioActiveSource();
    const isLocal = activeSource === 'local';
    const isEmbedded = activeSource === 'embedded';

    // One list holds every recording; the panel says which kind is the sound, and the lists mark the one in use
    const panel = $('ytDropdownPanel');
    if (panel) panel.dataset.recSource = activeSource;
    renderEmbeddedRow(isEmbedded);
    renderSyncedVideos();
    if (!isLocal) renderAudioFileList();

    // Update track mode radio checks
    SLOTS.forEach((slot) => {
        const radio = $(`ytTrack${slot.charAt(0).toUpperCase()}${slot.slice(1)}`);
        if (radio) radio.checked = state.slot === slot;
    });

    // Update dock icon and panel title
    updateRealAudioDockIcon();

    // Render local file view if local section is visible
    if (isLocal) {
        closeSheet(); // the video sheet belongs to YouTube playback: a local file has no video (closing pauses)
        renderAudioFile();
    }

    // Update the slot rows
    updateRecordingSlots();
}

/**
 * Handle switching between the 'original', 'backing' and 'solo' slots.
 */
export function switchRealAudioSlot(slot) {
    if (!isSlot(slot)) return;
    // Playing now: the other slot's sound takes over where this one is, whichever mix of file, stems, video or embedded audio
    const playingFrom = slot !== state.slot ? snapshotPlayback() : null;
    // A stem set that is playing stays the sound in the other slot (its mutes follow the slot)
    // (a video chosen for Solo is not replaced: it is a recording of that part, not another mix of the set)
    const soloVideo = slot === 'solo' && getSlotSource(slot) === 'youtube' && Boolean(getMediaForSlot(slot));
    if (slot !== state.slot && !soloVideo && getSlotSource(state.slot) === 'local' && carryStemSetToSlot(slot)) setSlotSource('local', slot);
    state.slot = slot;
    rememberLastSlot(getSongKey(), slot);

    // Notify YouTube of track mode change: updates the search string and searches again
    setYouTubeTrackMode(slot);

    // Notify Local Audio of slot change
    setAudioFileSlot(slot);

    applyEmbeddedAudioMode();
    if (getRealAudioActiveSource() !== 'embedded') window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));

    // Update panel view and dock icon
    updateRealAudioPanelView();
    updateGlobalAudioControls();
    if (playingFrom) carryPlaybackOver(playingFrom, slot);
}

let handoffGen = 0;

/** Where the sound that is playing now is, or null when nothing real is playing. */
function snapshotPlayback() {
    if (!isRealAudioPlaying()) return null;
    const source = getRealAudioActiveSource();
    let timeMs = 0;
    try {
        if (source === 'embedded') timeMs = embedded.source?.getTimeMs() || 0;
        else if (source === 'local') timeMs = getLocalRecording()?.source.getTimeMs() || 0;
        else timeMs = (jamYouTubeControl.snapshot().timeSec || 0) * 1000;
    } catch { /* start from the cursor */ }
    // A recording with sync points is the clock for the cursor, so the cursor's tick is the note it is on
    const tick = getAudioSyncSession() ? window.gpApi?.tickPosition : null;
    return { timeMs, tick: Number.isFinite(tick) ? tick : null };
}

/**
 * Keeps the audio going after a slot switch. A stem set shared by both slots already plays on (only its mutes change); any
 * other change (a different file, a video, the file's own audio) stopped or left the old sound, so the new slot's sound is
 * started here and the old one paused. A recording with map points finds its place from the cursor when it plays; one without
 * is moved to the time the old one had reached.
 */
async function carryPlaybackOver(from, slot) {
    const token = ++handoffGen;
    const stale = () => token !== handoffGen || state.slot !== slot;
    const target = getRealAudioActiveSource();
    const media = target === 'embedded' ? null : getMediaForSlot(slot);
    if (target !== 'embedded' && !media) return; // nothing attached to that slot: leave the sound as it is
    const mapped = Boolean(media && loadRecord(getSongKey(), media)?.points.length);
    try {
        if (target === 'embedded') {
            pauseYouTube();
            pauseAudioFile();
            if (!embedded.source?.isPlaying()) await playPauseEmbeddedAudio();
            if (!stale() && from.tick != null && getAudioSyncSession()) followSeekToBar(from.tick, null);
        } else if (target === 'local') {
            pauseYouTube();
            if (isAudioFilePlaying()) return;
            await playPauseAudioFile();
            if (stale()) { pauseAudioFile(); return; }
            const local = getLocalRecording()?.source;
            if (mapped && from.tick != null) followSeekToBar(from.tick, null);
            else if (!mapped && local) local.seek(from.timeMs);
        } else {
            pauseAudioFile();
            embedded.playGen++;
            embedded.source?.pause();
            // The video loads and plays by itself (the track mode change started it); if the player does not take it up, start it
            for (let waited = 0; waited < 8000; waited += 250) {
                if (stale()) return;
                const snap = jamYouTubeControl.snapshot();
                if (snap.playing && snap.videoId === media.videoId) break;
                if (waited >= 2500 && snap.videoId === media.videoId && !snap.buffering) jamYouTubeControl.play();
                await new Promise((r) => setTimeout(r, 250));
            }
            if (!stale() && mapped && from.tick != null) followSeekToBar(from.tick, null);
            else if (!stale() && !mapped && Math.abs(jamYouTubeControl.snapshot().timeSec * 1000 - from.timeMs) > 1500) {
                jamYouTubeControl.seek(from.timeMs / 1000);
            }
        }
    } catch (e) {
        console.warn('[Real Audio] could not carry the sound to the other part:', e);
    }
}

/**
 * Handle user switching between YouTube and Local Audio sources.
 */
export function switchRealAudioSource(source, { load = true } = {}) {
    if (source !== 'youtube' && source !== 'local' && source !== 'embedded') return;
    if (source === 'embedded' && !hasEmbeddedAudio()) return;

    // Pause whichever was currently playing before swapping
    pauseYouTube();
    pauseAudioFile();
    embedded.playGen++;
    embedded.source?.pause();

    setSlotSource(source, state.slot);
    if (source !== 'youtube') {
        closeSheet(); // a local or embedded file has no video (closing pauses)
    } else if (load) showYouTubeSource(); // a video that is being added loads itself
    applyEmbeddedAudioMode();
    if (source !== 'embedded') window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    updateRealAudioPanelView();
    setRealAudioRate(state.rate);
    updateGlobalAudioControls();
}

// --- Transport Delegation -----------------------------------------------------------------------------------------

export function isRealAudioAvailable() {
    const source = getRealAudioActiveSource();
    if (source === 'embedded') return hasEmbeddedAudio();
    return source === 'local' ? isAudioFileAvailable() : isYouTubeAvailable();
}

/** The recording the lock screen's seek buttons move: the file's own audio or the local file/stems, null for YouTube. */
export function getSeekableRealSource() {
    const kind = getRealAudioActiveSource();
    if (kind === 'embedded') return embedded.source;
    if (kind === 'local') return getLocalRecording()?.source || null;
    // A YouTube video seeks too (the platform media controls' scrubber and +/-10 s buttons)
    return getActiveRecording()?.source || null;
}

export function isRealAudioPlaying() {
    return isYouTubePlaying() || isAudioFilePlaying() || Boolean(embedded.source?.isPlaying());
}

let cancelRealCountIn = null;
let realCountInGen = 0;

function cancelRealCountInFn() {
    realCountInGen++;
    if (!cancelRealCountIn) return;
    const cancel = cancelRealCountIn;
    cancelRealCountIn = null;
    cancel();
}

export function playPauseRealAudio() {
    if (interceptTransport('playPause')) return;   // casting: the press is for the TV, and the recording stays silent here
    handoffGen++; // the person's own press settles what plays: stop carrying a sound over
    if (cancelRealCountIn) { cancelRealCountInFn(); return; }
    // With sync data and the count-in on, a bar of clicks at the recording's tempo comes before it starts
    if (synthPlayerState.countInEnabled && !isRealAudioPlaying()) {
        const plan = getAudioSyncSession()?.usable?.() ? getAudioSyncSession().countInPlan?.() : null;
        if (plan && shouldCountInForBar(synthPlayerState.countInMode, plan.isBeatOne)) {
            const gen = ++realCountInGen;
            const source = getRealAudioActiveSource();
            cancelRealCountIn = () => {};
            (async () => {
                if (source === 'embedded') {
                    await ensureEmbeddedSource();
                } else if (source === 'local') {
                    await prepareAudioFile();
                }
                await ensureClickContextRunning();
                if (gen !== realCountInGen || isRealAudioPlaying()) {
                    if (gen === realCountInGen) cancelRealCountIn = null;
                    return;
                }
                const includeDownbeat = Boolean(synthPlayerState.metronomeEnabled && plan.downbeatAtStart && !plan.downbeatMasked);
                cancelRealCountIn = scheduleCountInClicks({
                    beats: plan.beats,
                    intervalMs: plan.intervalMs,
                    includeDownbeat,
                    onStart: () => {
                        cancelRealCountIn = null;
                        if (gen !== realCountInGen) return;
                        if (includeDownbeat) getAudioSyncSession()?.skipCountInDownbeat?.(plan.downbeatIndex);
                        startRealAudio();
                    }
                });
            })().catch((e) => {
                console.warn('[Real Audio] count-in error:', e);
                if (gen === realCountInGen) cancelRealCountIn = null;
            });
            return;
        }
    }
    startRealAudio();
}

export function pauseRealAudio() {
    handoffGen++; // a pause ends a sound that was being carried to the other slot
    cancelRealCountInFn();
    pauseYouTube();
    pauseAudioFile();
    embedded.playGen++;
    embedded.source?.pause();
}

async function playPauseEmbeddedAudio() {
    if (embedded.source?.isPlaying()) {
        embedded.playGen++;
        embedded.source.pause();
        return;
    }
    const token = ++embedded.playGen;
    if (!await ensureEmbeddedSource()) return;
    if (token !== embedded.playGen) return;
    pauseSynthPlayer();
    clearSynthHighlights();
    pauseYouTube();
    pauseAudioFile();
    setActiveAudioMode('real');
    syncEmbeddedFollower('play', true);
    try {
        await embedded.source.play();
    } catch (e) {
        console.warn('[Real Audio] embedded play blocked:', e);
    }
}

function startRealAudio() {
    if (getRealAudioActiveSource() === 'embedded') {
        playPauseEmbeddedAudio();
    } else if (getRealAudioActiveSource() === 'local') {
        playPauseAudioFile();
    } else {
        playPauseYouTube();
    }
}

export function rewindRealAudio10Seconds() {
    if (getRealAudioActiveSource() === 'embedded') {
        if (embedded.source) embedded.source.seek(Math.max(0, embedded.source.getTimeMs() - 10000));
    } else if (getRealAudioActiveSource() === 'local') {
        rewindAudioFile10Seconds();
    } else {
        rewindYouTube10Seconds();
    }
}

/**
 * Called when a new song/score is loaded.
 */
export function updateSongForRealAudio() {
    state.slot = preferredSlot(getSongKey());
    setAudioFileSlot(state.slot);
    updateRealAudioPanelView();
    updateRealAudioDockIcon();
    setRealAudioRate(1);
    updateGlobalAudioControls();
    // A file with its own audio opens on it (its sync points are in the file), as a recording with sync points does
    if (state.slot === 'original' && getRealAudioActiveSource() === 'embedded') {
        setActiveAudioMode('real');
        return;
    }
    applyEmbeddedAudioMode();
}

/**
 * Initialize event listeners for the consolidated Real Audio panel.
 */
export function initRealAudioController() {
    ensureYouTubeSource(); // so the media controls hear the video from the start
    if (state.initialized) return;
    state.initialized = true;

    // A recording that is picked or added makes its kind the sound: a file, or a video
    window.addEventListener('majestictab:use-source', (e) => {
        const source = e.detail?.source;
        if (getRealAudioActiveSource() !== source) switchRealAudioSource(source, { load: e.detail?.load !== false });
        // A new stem set records its source before asking (addStems.js, splitSheet.js): the panel and the mixer still have to hear
        else if ($('ytDropdownPanel') && $('ytDropdownPanel').dataset.recSource !== source) updateRealAudioPanelView();
    });

    // Whether the open file carries audio is known only once its player is set up (and is false again when it closes)
    window.addEventListener('majestictab:embedded-audio', () => {
        if (!hasEmbeddedAudio()) destroyEmbeddedSource();
        else applyEmbeddedAudioMode();
        updateRealAudioPanelView();
        updateGlobalAudioControls();
    });

    // The player reports a video's title and channel once it has loaded: the slot rows name the video
    onYouTubeEvent((e) => {
        if (e.type === 'info') updateRecordingSlots();
        else if (e.type === 'state' && e.playing) { embedded.playGen++; embedded.source?.pause(); }
    });
    onTransportEvent((e) => {
        if (e.type === 'state') {
            if (e.playing) { embedded.playGen++; embedded.source?.pause(); }
            syncEmbeddedFollower('stop');
        } else if (e.type === 'ready' || e.type === 'attached') {
            applyEmbeddedAudioMode();
        } else if (e.type === 'detached') {
            destroyEmbeddedSource();
        }
    });

    // Track Slot radio buttons
    $('ytTrackOriginal')?.addEventListener('change', () => {
        if ($('ytTrackOriginal')?.checked) switchRealAudioSlot('original');
    });
    $('ytTrackBacking')?.addEventListener('change', () => {
        if ($('ytTrackBacking')?.checked) switchRealAudioSlot('backing');
    });
    $('ytTrackSolo')?.addEventListener('change', () => {
        if ($('ytTrackSolo')?.checked) switchRealAudioSlot('solo');
    });

    // Speed pills
    document.querySelectorAll('#realAudioRates [data-rate]').forEach((b) => {
        b.addEventListener('click', (e) => {
            e.stopPropagation();
            setRealAudioRate(Number(b.dataset.rate));
        });
    });

    // Slot rows
    $('slotRowOriginal')?.addEventListener('click', () => switchRealAudioSlot('original'));
    $('slotRowBacking')?.addEventListener('click', () => switchRealAudioSlot('backing'));
    $('slotRowSolo')?.addEventListener('click', () => switchRealAudioSlot('solo'));

    window.addEventListener(SYNC_CHANGED_EVENT, () => {
        applySyncedDefaults();
        renderSyncedVideos();
        updateRecordingSlots();
    });

    updateRealAudioDockIcon();
    updateRecordingSlots();
}

// A recording's speed, like the synth's, is a practice setting: each song opens at 100%
if (typeof window !== 'undefined') {
    window.addEventListener('majestictab:file-loaded', () => { if (state.rate !== 1) setRealAudioRate(1); });
}
