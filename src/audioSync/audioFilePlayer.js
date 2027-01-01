// audioFilePlayer.js
// The "Audio File" panel: pick a recording of the song from this device (a studio track, a live recording, your own
// take), play it with a waveform and speed buttons, and sync the score to it (see audioSyncUi.js). It is the third
// audio mode next to the synth and YouTube. Files are kept on the device (audioFileStore.js), keyed to the song, and a
// sync record remembers each file's name, length and fingerprint so a missing file can be relinked.

import { keyStorage } from '../folderLibraryPlayer.js';
import { isPathKey, isPathAudioId, pathRemoveAudio } from '../folderLibraryPlayer.js';
import { toggleYouTubePanel } from '../soundPlayer.js';
import { getSongKey } from '../songState.js';
import { readPendingSearch, clearPendingSearch } from '../searchHandback.js';
import { pauseSynthPlayer, clearSynthHighlights, onTransportEvent } from '../gpProcessor/gpPlayer.js';
import { setActiveAudioMode, updateGlobalAudioControls } from '../utils/navigationUtils.js';
import { createLocalAudioSource } from './localAudioSource.js';
import { watchSourceForLockScreen } from './lockScreenSource.js';
import { createDecodedAudioSource, decodedPlaybackSupported } from './decodedAudioSource.js';
import { readAudioDuration } from './audioDuration.js';
import {
    saveAudioFile, listAudioFilesForSong, getAudioFile, getAudioSource, unlinkAudioFile, fingerprintOf, MAX_AUDIO_BYTES,
    relinkAudioFile, recordRemovedAudio
} from './audioFileStore.js';
import { AUDIO_FILES_CHANGED_EVENT } from './audioBackup.js';
import { adoptUnassignedAudio, detachLibraryAudio } from './libraryAudio.js';
import { isJamHosting, JAM_BRIDGE_EVENT } from './jamBridge.js';
import { showToast } from '../utils/toast.js';
import { listRecords, loadRecord, loadStoredRecord, saveRecord, deleteRecord, mediaKey, SYNC_CHANGED_EVENT } from './syncStore.js';
import { listRecordingMeta, forgetRecordingMeta, setRecordingMeta, roleAfterMove, orderRecordings, roleLabel, tracksNote } from './recordingMeta.js';
import { mountSyncRow } from './audioSyncUi.js';
import { createStemSource, createChunkedStemSource, createStreamingStemSource, applyMutes, applyLevels, getMutedIds, setMutedIds, resetMutedIds, defaultMutedIds, lockedMutedIds, getLevels, setLevel, resetLevels, stemsOfMeta, canSolo, soloStemLead } from './stemSet.js';
import { getInstrumentMode } from '../utils/tuningUtils.js';
import { SLOTS, slotName, isSlot, otherSlots, partOfRole } from './slots.js';
import { audioProvenance } from '../provenance.js';
import { openFileInput } from '../utils/iosPick.js';

const LAST_FILE_KEY = (songKey) => `audio_file_last_${encodeURIComponent(String(songKey).toLowerCase())}`;
const SLOT_FILE_KEY = (songKey, slot) => `audio_file_${encodeURIComponent(String(songKey).toLowerCase())}_${slot}`;
const LENGTH_TOLERANCE_MS = 1500;
/** The panel shows a recording (`detail` is its metadata) or none (null). */
export const AUDIO_FILE_SHOWN_EVENT = 'audio-file-shown';

const state = {
    isOpen: false,
    currentSlot: 'original', // 'original' | 'backing' | 'solo'
    files: [],          // stored files for this song (metadata)
    missing: [],        // local recordings the song has sync points for whose file is not on this device
    currentId: null,
    meta: null,         // metadata of the loaded file
    source: null,       // the MediaSource of the loaded file
    stemFallback: false, // true when a stem set fell back to playing the lead file alone
    rate: 1,
    transpose: 0,       // semitones the open tab is transposed by
    relinkTarget: null, // media descriptor being relinked, or null when choosing a new file
    // A song is known by its file name until its score has been read, then by artist and title. Files added in
    // between are linked to the first and moved to the second.
    songFinal: false,
    pendingAdds: []     // { id, key } of files added while the song's key was still provisional
};

const syncListeners = new Set();
const notifySync = (kind) => syncListeners.forEach((cb) => { try { cb(kind); } catch (e) { console.error('[Audio Sync] listener error:', e); } });

const $ = (id) => document.getElementById(id);

const clock = (ms) => {
    const total = Math.max(0, Math.floor((ms || 0) / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};
const megabytes = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

let lastStatus = '';
function setStatus(text) {
    lastStatus = text || '';
    const el = $('afStatus');
    if (el) {
        el.textContent = text || '';
        el.title = text || '';
    }
}

// --- Public state for the global transport -------------------------------------------------------------------------

/** The loaded audio file as a recording for a tab without bars: `{ source, media }`, or null. */
export function getLocalRecording() {
    return state.source && state.meta ? { source: state.source, media: mediaOf(state.meta) } : null;
}

export function isAudioFileAvailable() {
    return Boolean(state.currentId && state.files.some(f => f.id === state.currentId));
}

export function isAudioFilePlaying() {
    return Boolean(state.source?.isPlaying());
}

let playGeneration = 0;

export function pauseAudioFile() {
    playGeneration++;
    state.source?.pause();
}

export function rewindAudioFile10Seconds() {
    if (!state.source) return;
    state.source.seek(Math.max(0, state.source.getTimeMs() - 10000));
}

export async function playPauseAudioFile() {
    if (state.source?.isPlaying()) {
        pauseAudioFile();
        return;
    }
    const token = ++playGeneration;
    if (!await ensureSource()) {
        toggleAudioFilePanel(true);
        return;
    }
    if (token !== playGeneration) return;
    // One audio mode at a time
    pauseSynthPlayer();
    clearSynthHighlights();
    setActiveAudioMode('audio');
    try {
        await state.source.play();
    } catch (e) {
        setStatus('Press play again to start the audio');
        console.warn('[Audio File] play blocked:', e);
    }
}

// --- Loading -------------------------------------------------------------------------------------------------------

function destroySource() {
    if (state.source) {
        state.source.destroy();
        state.source = null;
    }
    state.meta = null;
    state.stemFallback = false;
}

let pendingRefresh = null;

function refreshFiles() {
    const run = (async () => {
        const songKey = getSongKey();
        let files;
        try {
            files = await listAudioFilesForSong(songKey);
        } catch (e) {
            console.warn('[Audio File] could not list files:', e);
            files = [];
        }
        // A song's identity changes once its score has been read; drop a listing made for the earlier one
        if (songKey !== getSongKey()) return;
        state.files = files;
        // Files the song has but no slot uses (for example from a backup made before slots were saved) fill the empty slots
        const adopted = adoptUnassignedAudio(songKey, files);
        if (adopted) window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
        const stored = new Set(state.files.map(f => f.id));
        state.missing = listRecords(songKey)
            .filter(r => r.media.kind === 'local' && !stored.has(r.media.audioId))
            .map(r => r.media);
        if (!state.currentId || !stored.has(state.currentId)) {
            const slot = state.currentSlot || 'original';
            const slotFileId = fileIdOfSlot(songKey, slot);
            const next = state.files.find(f => f.id === slotFileId) || (slot === 'original' ? state.files[0] : null) || null;
            if (state.currentId !== (next?.id ?? null)) destroySource();
            state.currentId = next?.id ?? null;
        }
        render();
        updateGlobalAudioControls();
        // The panel can be open before the list arrives (right after the song loads): load the selection then
        if (state.isOpen && state.currentId && !state.source) await ensureSource();
        // A song that opens on a local file loads it when it opens, so its recording bar is there before the first Play
        else if (state.currentId && !state.source && opensOnFile(songKey, state.currentSlot || 'original')) await ensureSource();
    })();
    pendingRefresh = run;
    run.finally(() => { if (pendingRefresh === run) pendingRefresh = null; });
    return run;
}

/** Resolves once any in-flight file list refresh and initial source load have finished. */
export async function awaitAudioFilesReady() {
    if (pendingRefresh) await pendingRefresh;
    if (loading) await loading;
}

/**
 * Part of opening a song, when its sound is a local file: resolves once that file can play. `onWait` is called only if
 * there is a file to wait for, so a song without one does not wait for the file list.
 */
export async function prepareAudioFile(onWait) {
    if (!fileIdOfSlot(getSongKey(), state.currentSlot || 'original')) return;
    onWait?.();
    await pendingRefresh?.catch(() => {});
    await ensureSource();
}

/** Does the part play a local file: Original when that is its chosen source, Backing and Solo unless another source is. */
function opensOnFile(songKey, slot) {
    let source = null;
    try { source = keyStorage.getItem(`real_audio_source_${encodeURIComponent(String(songKey).toLowerCase())}_${slot}`); } catch { /* optional */ }
    return source === 'local' || (slot !== 'original' && !source);
}

/** The file a part plays: its own, and for Backing and Solo with no file, the song's stem set. */
function fileIdOfSlot(songKey, slot) {
    try {
        const own = keyStorage.getItem(SLOT_FILE_KEY(songKey, slot));
        if (own) return own;
        if (slot === 'original') return keyStorage.getItem(LAST_FILE_KEY(songKey));
        return soloStemLead(songKey, getInstrumentMode());
    } catch { return null; }
}

/**
 * Decoded samples first: their clock is exact after a seek, which an audio element's is not for some formats (see
 * decodedAudioSource.js). The audio element is the fallback for a file the webview cannot decode, one too long to hold
 * in memory, or a webview without AudioWorklet. `localStorage.mt_decoded_audio = 'off'` forces the element, for debugging.
 */
export async function openAudioSource(file, { onError } = {}) {
    let forceElement = false;
    try { forceElement = localStorage.getItem('mt_decoded_audio') === 'off'; } catch { /* optional */ }
    if (!forceElement && decodedPlaybackSupported()) {
        const decoded = createDecodedAudioSource(file);
        try {
            await decoded.ready();
            return decoded;
        } catch (e) {
            console.warn('[Audio File] decoded playback unavailable, using the audio element:', e.message);
            decoded.destroy();
        }
    }
    const element = createLocalAudioSource(file);
    try {
        await element.ready();
        return element;
    } catch (e) {
        element.destroy();
        onError?.(e.message);
        return null;
    }
}

/** The parts of the stem set the file leads, or null when it is a file on its own. */
function stemsOfFile(id) {
    return stemsOfMeta(listRecordingMeta(getSongKey())[mediaKey({ kind: 'local', audioId: id })]);
}

/** The mixing source of a stem set, with the parts the current sound mutes switched off; null to fall back to the lead file alone. */
async function openStemSet(rec, stems, reading) {
    const unpitched = (audioId) => /drum|perc/i.test(stems.find((m) => m.audioId === audioId)?.instrument || '');
    const nameOf = (audioId) => stems.find((m) => m.audioId === audioId)?.label || 'Stem';
    const others = (await Promise.all(stems.filter((m) => m.audioId !== rec.id).map(async (m) => {
        const r = await reading.get(m.audioId);
        return r && { id: m.audioId, name: nameOf(m.audioId), unpitched: unpitched(m.audioId), type: r.type, size: r.size, read: r.read, durationMs: r.durationMs };
    }))).filter(Boolean);
    if (!others.length) return null;
    const spec = { lead: { id: rec.id, name: nameOf(rec.id), unpitched: unpitched(rec.id), type: rec.type, size: rec.size, read: rec.read, durationMs: rec.durationMs }, others };
    // Only the chunked source reads in parts: the others take each file whole, which is read when one of them is tried
    const whole = async (part) => ({ ...part, read: undefined, data: (await getAudioFile(part.id))?.data });
    let loaded = null;
    const wholeSpec = () => (loaded ||= (async () => ({ lead: await whole(spec.lead), others: await Promise.all(others.map(whole)) }))());
    const slot = state.currentSlot || 'original';
    const applyState = async (source) => {
        await source.ready();
        applyLevels(source, getLevels(getSongKey(), slot));
        await applyMutes(source, getMutedIds(getSongKey(), slot, stems, getInstrumentMode()));
    };

    let forceElement = false;
    try { forceElement = localStorage.getItem('mt_decoded_audio') === 'off'; } catch { /* optional */ }
    if (!forceElement && decodedPlaybackSupported()) {
        // In chunks first: ready after a few seconds of each stem. Decoding the whole set is for what chunks cannot read.
        for (const create of [createChunkedStemSource, createStemSource]) {
            let decoded = null;
            try {
                decoded = create(create === createChunkedStemSource ? spec : await wholeSpec());
                await applyState(decoded);
                decoded.preload?.(); // not awaited: the muted parts are decoded behind, ready for the other sounds
                return decoded;
            } catch (e) {
                console.warn('[Audio File] could not open the stems this way:', e.message);
                decoded?.destroy();
            }
        }
    }

    const streaming = createStreamingStemSource(await wholeSpec());
    try {
        await applyState(streaming);
        return streaming;
    } catch (e) {
        console.warn('[Audio File] could not open the stems:', e);
        streaming.destroy();
        setStatus(e.message);
        return null;
    }
}

/** Loads the selected file from storage into a playable source. Resolves true when a source is ready. */
let loading = null;
let loadingId = null;
function ensureSource() {
    if (state.source) return Promise.resolve(true);
    if (!state.currentId) return Promise.resolve(false);
    // A load still running for another file (the previous song's) is not this one's: it drops itself when it finishes
    if (loading && loadingId === state.currentId) return loading;
    const id = loadingId = state.currentId;
    const run = (async () => {
        try {
            // the stems are read side by side with the lead file: in a server library each is a download
            const reading = new Map((stemsOfFile(id) || []).filter((m) => m.audioId !== id).map((m) => [m.audioId, getAudioSource(m.audioId)]));
            reading.forEach((p) => p.catch(() => {}));   // openStemSet takes the error
            const stems = stemsOfFile(id);
            // a stem set is played from the files where they are; a file on its own is read whole
            let rec = await (stems ? getAudioSource(id) : getAudioFile(id));
            if (!rec) {
                await refreshFiles();
                return false;
            }
            let source = stems && await openStemSet({ ...rec, id }, stems, reading);
            if (!source) {
                if (stems) rec = await getAudioFile(id);
                source = rec && await openAudioSource(
                    { id, name: rec.name, type: rec.type, data: rec.data, durationMs: rec.durationMs },
                    { onError: setStatus }
                );
            }
            if (!source) return false;
            const { data, read, ...meta } = rec;
            if (state.currentId !== id) {
                source.destroy();
                return false;
            }
            state.source = source;
            watchSourceForLockScreen(source);
            state.stemFallback = Boolean(stems && !source.parts);
            state.meta = meta;
            source.setRate(state.rate);
            source.setTranspose?.(state.transpose);
            source.on((e) => {
                if (e.type === 'state') {
                    updateGlobalAudioControls();
                    updatePlayIcon();
                    notifySync(e.playing ? 'play' : 'stop');
                } else if (e.type === 'parts' || e.type === 'buffering') {
                    renderStems();
                }
            });
            try { keyStorage.setItem(LAST_FILE_KEY(getSongKey()), id); } catch { /* optional */ }
            render();
            notifySync('idle');
            return true;
        } catch (e) {
            console.warn('[Audio File] could not load the file:', e);
            setStatus('Could not open the saved file');
            return false;
        } finally {
            if (loadingId === id) loading = null;
        }
    })();
    loading = run;
    return run;
}

/** A file is being picked or added: make a file the slot's sound (the controller switches the source). */
function useFileSource() {
    window.dispatchEvent(new CustomEvent('majestictab:use-source', { detail: { source: 'local' } }));
}
const fileSourceActive = () => document.getElementById('ytDropdownPanel')?.dataset.recSource === 'local';

async function selectFile(id) {
    useFileSource();
    const songKey = getSongKey();
    const slot = state.currentSlot || 'original';
    try {
        keyStorage.setItem(SLOT_FILE_KEY(songKey, slot), id);
        if (slot === 'original') keyStorage.setItem(LAST_FILE_KEY(songKey), id);
    } catch { /* optional */ }
    // The Original recording row and the empty-state line in the panel read this attachment
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    if (id === state.currentId && state.source) return;
    destroySource();
    state.currentId = id;
    render();
    await ensureSource();
}

// --- Adding and relinking files ------------------------------------------------------------------------------------

function mediaOf(meta) {
    return { kind: 'local', audioId: meta.id, name: meta.name, durationMs: meta.durationMs ?? null, fingerprint: meta.fingerprint };
}

/**
 * Adds a file chosen in Edit sounds to `part`. `alternate` keeps what Full band plays and lists the file as another version.
 * Resolves `{ meta }`, or `{ error }` with the line to show.
 */
export async function addAudioFile(file, { part, alternate = false } = {}) {
    const role = part === 'original' ? (alternate ? 'alternate' : 'original') : part;
    const meta = await addFile(file, { role });
    // A search in the browser for this song's audio is answered
    const pending = meta ? readPendingSearch() : null;
    if (pending?.kind === 'audio' && pending.playerKey === getSongKey()) clearPendingSearch();
    return meta ? { meta } : { error: lastStatus || 'The file was not added' };
}

async function addFile(file, { relink = null, role = null } = {}) {
    if (file.size > MAX_AUDIO_BYTES) {
        setStatus(`That file is too large (limit ${Math.round(MAX_AUDIO_BYTES / 1048576)} MB)`);
        return;
    }
    const songKey = getSongKey();
    try {
        setStatus('Reading the file...');
        const data = await file.arrayBuffer();
        if (relink) {
            const fingerprint = await fingerprintOf(data);
            const durationMs = (await readAudioDuration(data, file.type))?.durationMs ?? null;
            const sameFile = fingerprint === relink.fingerprint;
            const sameLength = durationMs === null || relink.durationMs === null || Math.abs(durationMs - relink.durationMs) <= LENGTH_TOLERANCE_MS;
            if (!sameFile && !sameLength && !confirm('This file is a different length from the one the map points were made with, so they will probably not line up. Use it anyway?')) {
                setStatus('');
                return;
            }
            setStatus('Saving...');
            const meta = await saveAudioFile({
                id: relink.audioId, name: file.name, type: file.type || 'audio/mpeg', data, songKey,
                durationMs
            });
            // The record keeps pointing at the same id, with the file that is now on this device
            const rec = loadStoredRecord(songKey, relink);
            if (rec) saveRecord(songKey, mediaOf(meta), rec.points);
            await finishAdd(meta);
            return;
        }
        const length = await readAudioDuration(data, file.type);
        setStatus('Saving...');
        const meta = await saveAudioFile({
            name: file.name, type: file.type || 'audio/mpeg', data, songKey,
            durationMs: length?.durationMs ?? null, ...(role ? { role } : {}), provenance: audioProvenance(file)
        });
        // A folder library song keeps the role in song.json; elsewhere the recording's own note lists it under its part only
        if (role && role !== 'original' && !isPathKey(songKey)) {
            const media = { kind: 'local', audioId: meta.id };
            const prev = listRecordingMeta(songKey)[mediaKey(media)];
            setRecordingMeta(songKey, media, { ...(prev || {}), role, label: prev?.label || file.name.replace(/\.[^.]+$/, '') });
        }
        if (role === 'alternate') return await finishAlternate(meta);
        return await finishAdd(meta, { role }) ? meta : null;
    } catch (e) {
        console.warn('[Audio File] could not add the file:', e);
        setStatus(e?.message || 'Could not save that file');
    }
}

/** Another version: listed, and nothing that plays changes. A format this device cannot play is not kept. */
async function finishAlternate(meta) {
    const songKey = getSongKey();
    const rec = await getAudioFile(meta.id);
    const probe = rec && await openAudioSource({ id: meta.id, name: rec.name, type: rec.type, data: rec.data, durationMs: rec.durationMs }, { onError: setStatus });
    if (!probe) {
        await unlinkAudioFile(meta.id, songKey);
        await refreshFiles();
        return null;
    }
    probe.destroy();
    if (!state.songFinal) state.pendingAdds.push({ id: meta.id, key: songKey });
    await refreshFiles();
    setStatus('');
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    return meta;
}

async function finishAdd(meta, { role = null } = {}) {
    useFileSource();
    if (!state.songFinal) state.pendingAdds.push({ id: meta.id, key: getSongKey() });
    // A path song's file added with a role (the person said what it is) goes to the part that role belongs to; an alternate is not chosen for either part
    const slot = role ? (role === 'alternate' ? null : role) : (state.currentSlot || 'original');
    try {
        if (slot) keyStorage.setItem(SLOT_FILE_KEY(getSongKey(), slot), meta.id);
        if (slot === 'original') keyStorage.setItem(LAST_FILE_KEY(getSongKey()), meta.id);
    } catch { /* optional */ }
    destroySource();
    state.currentId = meta.id;
    await refreshFiles();
    const ok = await ensureSource();
    if (!ok) {
        // This platform can't play the format: don't keep a file nobody can use
        await unlinkAudioFile(meta.id, getSongKey());
        state.currentId = null;
        await refreshFiles();
        return false;
    }
    setStatus('');
    // The Original recording row and the empty-state line in the panel read this attachment
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    return true;
}

/** Removes a file from this device and its sync points with it; if it was the loaded one the list shows the next. */
export async function removeFile(id) {
    const songKey = getSongKey();
    const meta = state.files.find(f => f.id === id);
    if (isPathAudioId(id)) return removeLibraryFile(songKey, id);   // folder library: the file is in the song folder, not in the audio store
    try {
        for (const slot of SLOTS) if (keyStorage.getItem(SLOT_FILE_KEY(songKey, slot)) === id) keyStorage.removeItem(SLOT_FILE_KEY(songKey, slot));
    } catch { /* optional */ }
    if (id === state.currentId) destroySource();
    detachLibraryAudio(id);
    await unlinkAudioFile(id, songKey);
    if (meta?.name) recordRemovedAudio(songKey, { name: meta.name, size: meta.size || 0 });
    deleteRecord(songKey, { kind: 'local', audioId: id, name: meta?.name || '' });
    forgetRecordingMeta(songKey, { kind: 'local', audioId: id });
    if (state.currentId === id) state.currentId = null;
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    await refreshFiles();
}

/** Removes a path song's audio file from its song folder, with its mappings. The row stays when that could not be done. */
async function removeLibraryFile(songKey, id) {
    if (id === state.currentId) { destroySource(); state.currentId = null; }
    const out = await pathRemoveAudio(songKey, id);
    if (out?.ok) forgetRecordingMeta(songKey, { kind: 'local', audioId: id });
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    await refreshFiles();
    if (!out?.ok) showToast(out?.reason === 'in-pack' ? 'This audio is inside a music pack in the song folder, so it cannot be removed' : 'The file was not removed', 'danger');
    else if (out.kept?.length) showToast('Removed. A file that changed meanwhile was kept.', 'success');
}

/**
 * Moves a file to another part by changing its role: Backing and Solo list their own role, Full band the rest.
 * A part that played it lets go of it, and the new part takes it when that part has no file yet.
 */
export function moveFile(id, toSlot) {
    const songKey = getSongKey();
    const media = { kind: 'local', audioId: id };
    const meta = state.files.find((f) => f.id === id);
    const prev = listRecordingMeta(songKey)[mediaKey(media)];
    setRecordingMeta(songKey, media, { ...(prev || {}), role: roleAfterMove(prev?.role, toSlot), label: prev?.label || String(meta?.name || '').replace(/\.[^.]+$/, '') || undefined });
    try {
        for (const from of otherSlots(toSlot)) {
            if (keyStorage.getItem(SLOT_FILE_KEY(songKey, from)) !== id) continue;
            keyStorage.removeItem(SLOT_FILE_KEY(songKey, from));
            if (!keyStorage.getItem(SLOT_FILE_KEY(songKey, toSlot))) keyStorage.setItem(SLOT_FILE_KEY(songKey, toSlot), id);
        }
        // Full band falls back to the file last used: a file moved away from it is not that any more
        if (toSlot !== 'original' && keyStorage.getItem(LAST_FILE_KEY(songKey)) === id) keyStorage.removeItem(LAST_FILE_KEY(songKey));
    } catch { /* optional */ }
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    render();
}

const pointsLabel = (count) => (count ? `Mapped · ${count} ${count === 1 ? 'point' : 'points'}` : 'Not mapped');

// --- Rendering -----------------------------------------------------------------------------------------------------

function fileRow({ title, detail, selected, missing, onSelect }) {
    const row = document.createElement('div');
    row.className = 'vrow';
    if (missing) row.classList.add('is-missing');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', selected ? 'true' : 'false');
    const rd = document.createElement('span'); rd.className = 'rd'; rd.setAttribute('aria-hidden', 'true');
    const t = document.createElement('span'); t.className = 't';
    const b = document.createElement('b'); b.textContent = title; b.title = title;
    const sub = document.createElement('span'); sub.textContent = detail;
    t.append(b, sub);
    btn.append(rd, t);
    if (onSelect) btn.addEventListener('click', onSelect); else btn.disabled = true;
    row.append(btn);
    return row;
}

/** The ids of the files that are parts of a stem set, and the keys of the sets' leads. */
function stemIndex(metas) {
    return {
        inSet: new Set(Object.values(metas).flatMap((m) => (stemsOfMeta(m) || []).map((s) => s.audioId))),
        leads: new Set(Object.entries(metas).filter(([, m]) => stemsOfMeta(m)).map(([k]) => k))
    };
}

/**
 * The audio files of the song as the lists show them, in the order recordingMeta.js defines (by role first, then the pack's
 * order, then as the store lists them): `{ file, meta, nested, title, detail, count, stems }`. `include(file, metas)` says
 * which files are listed; `slot` adds what a stem set starts without there.
 */
export function fileEntries({ include = () => true, slot = null } = {}) {
    const songKey = getSongKey();
    const metas = listRecordingMeta(songKey);
    const { inSet, leads } = stemIndex(metas);
    // The parts of a stem set are chosen in the Stems list, not listed as recordings of their own; a file saved as a stem
    // is a part too, whether or not a set names it (Edit sounds lists the loose ones, so a stray one can still be removed)
    const isPart = (f) => {
        if (state.stemFallback) return false;
        const key = mediaKey({ kind: 'local', audioId: f.id });
        if (leads.has(key)) return false;
        return inSet.has(f.id) || metas[key]?.role === 'stem';
    };
    const ordered = orderRecordings(state.files.filter((f) => !isPart(f) && include(f, metas)), (f) => mediaKey({ kind: 'local', audioId: f.id }), metas);
    return ordered.map(({ item: f, meta, nested }) => entryOf(f, meta, nested, slot, songKey));
}

// A library song's record may not state a length: the loaded file's is used, and kept while the app runs. Unknown is left out
const heardLengths = new Map();
function lengthOf(f) {
    if (state.source && state.currentId === f.id && state.source.durationMs) heardLengths.set(f.id, state.source.durationMs);
    const ms = f.durationMs || heardLengths.get(f.id);
    return ms ? clock(ms) : null;
}

function entryOf(f, meta, nested, slot, songKey = getSongKey()) {
    // loadRecord resolves inherited points (splitFrom / stemOf / shared original) as well as the file's own
    const count = (songKey ? loadRecord(songKey, mediaOf(f))?.points?.length : 0) || 0;
    // A set of stems says, under Backing and Solo, how many of its parts that sound starts without (the person's own mix once changed)
    const stems = stemsOfMeta(meta);
    const mutedNote = stems && slot && slot !== 'original'
        ? `${getMutedIds(songKey, slot, stems, getInstrumentMode()).length} of ${stems.length} stems muted`
        : '';
    // A set of stems is one row: its size is all of its parts', not the lead's alone
    const size = stems ? (stems.reduce((n, s) => n + (state.files.find((x) => x.id === s.audioId)?.size || 0), 0) || f.size) : f.size;
    const detail = [roleLabel(meta), 'Audio file', mutedNote || tracksNote(meta), lengthOf(f), megabytes(size), pointsLabel(count)].filter(Boolean).join(' \u00b7 ');
    return { file: f, meta, nested, title: meta?.label || f.name, detail, count, stems };
}

/** Files saved as a stem that no set names. */
export function looseStemEntries() {
    const metas = listRecordingMeta(getSongKey());
    const { inSet, leads } = stemIndex(metas);
    return state.files.filter((f) => {
        const key = mediaKey({ kind: 'local', audioId: f.id });
        return metas[key]?.role === 'stem' && !inSet.has(f.id) && !leads.has(key);
    }).map((f) => entryOf(f, metas[mediaKey({ kind: 'local', audioId: f.id })], false, null));
}

/** The recordings with map points whose file is not on this device. */
export const missingFiles = () => [...state.missing];

/**
 * Which files a part lists: those whose role in the pack is for it (a backing role is for Backing, a solo role for Solo,
 * every other role and a file with no role for Full band), the file it plays now (`sel`), and a stem set under each part
 * that can play it.
 */
export const filesForPart = (slot, sel) => (f, metas) => {
    const meta = metas[mediaKey({ kind: 'local', audioId: f.id })];
    // A set of stems is every part's sound: Full band hears all of it, Backing starts without the guitars, Solo with only them
    const stems = stemsOfMeta(meta);
    if (stems) return slot !== 'solo' || canSolo(stems, getInstrumentMode());
    return partOfRole(meta?.role) === slot || (sel?.kind === 'local' && sel.audioId === f.id);
};

/**
 * The rows for the audio files of one slot. `selected(id)` says which one it plays, and `beforeSelect` runs before a row is
 * pressed (the Sound panel lists both slots at once, so a row of the other slot first makes that slot the active one).
 */
export function buildFileRows({ include = () => true, selected, beforeSelect = null, slot = null } = {}) {
    return fileEntries({ include, slot }).map(({ file: f, title, detail, nested }) => {
        const row = fileRow({
            title, detail, selected: selected ? selected(f.id) : (f.id === state.currentId && fileSourceActive()),
            onSelect: () => { beforeSelect?.(); selectFile(f.id); }
        });
        if (nested) row.classList.add('vrow-nested');
        return row;
    });
}

/** The files that were attached on another device and are not here: a row to choose the file again. */
export function buildMissingFileRows() {
    return state.missing.map((m) => fileRow({
        title: m.name || 'Audio file',
        detail: 'Not on this device. Choose the same file to use its map points.',
        missing: true,
        onSelect: () => window.dispatchEvent(new CustomEvent('majestictab:edit-sounds', { detail: { view: 'detail', kind: 'missing', id: m.audioId } }))
    }));
}

function render() {
    const list = $('afFileList');
    if (!list) return;
    const rows = buildFileRows();
    rows.push(...buildMissingFileRows());
    list.replaceChildren(...rows);
    if ($('afFileSection')) $('afFileSection').hidden = rows.length === 0;

    renderStems();
    const loaded = Boolean(state.source);
    // The Split into stems button follows the recording that is loaded (splitSheet.js)
    window.dispatchEvent(new CustomEvent(AUDIO_FILE_SHOWN_EVENT, { detail: loaded ? state.meta : null }));
    if ($('afPlayer')) $('afPlayer').hidden = !loaded;
    if ($('afPanelTitle')) $('afPanelTitle').textContent = state.meta?.name || 'Audio File';
    if (loaded) {
        updatePlayIcon();
    }
}

// --- The stems of a set: which parts are heard -------------------------------------------------------------------

const hasParts = () => Boolean(state.source?.parts && state.source.parts().length > 1);

// One strip per stem, built like the Synth panel's mixer (mixerPanel.js): name, Mute and Solo, then Level.
function stemStrip(p) {
    const box = document.createElement('div');
    box.className = 'track-mix';
    box.dataset.id = p.id;
    const head = document.createElement('div');
    head.className = 'track-mix-head';
    const name = document.createElement('span');
    name.className = 'track-mix-name';
    name.textContent = p.name;
    name.title = p.name;
    const toggles = document.createElement('div');
    toggles.className = 'track-mix-toggles';
    [['mixer-mute-btn', 'Mute', 'M'], ['mixer-solo-btn', 'Solo', 'S']].forEach(([cls, label, letter]) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn btn-sm theme-control-btn mixer-toggle ${cls}`;
        btn.textContent = letter;
        btn.title = label;
        btn.setAttribute('aria-pressed', 'false');
        btn.setAttribute('aria-label', `${label} ${p.name}`);
        toggles.append(btn);
    });
    head.append(name, toggles);
    const sliders = document.createElement('div');
    sliders.className = 'track-mix-sliders';
    const wrap = document.createElement('div');
    wrap.className = 'mixer-slider';
    const label = document.createElement('span');
    label.className = 'mixer-slider-label';
    label.textContent = 'Level';
    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'mixer-volume';
    input.min = '0'; input.max = '150'; input.step = '1';
    input.setAttribute('aria-label', `${p.name} level`);
    const badge = document.createElement('span');
    badge.className = 'theme-value-badge mixer-volume-badge';
    wrap.append(label, input, badge);
    sliders.append(wrap);
    box.append(head, sliders);
    return box;
}

function renderStems() {
    const section = $('afStemSection');
    const list = $('afStemList');
    if (!section || !list) return;
    section.hidden = !hasParts();
    if (section.hidden) {
        list.replaceChildren();
        delete list.dataset.key;
        resetVocals();
        return;
    }
    const parts = state.source.parts();
    // Built once per set, then updated in place, so a slider being dragged is not replaced under the finger
    const key = parts.map((p) => p.id).join('|');
    if (list.dataset.key !== key) {
        list.replaceChildren(...parts.map(stemStrip));
        list.dataset.key = key;
    }
    const lockedNow = new Set(lockedMutedIds(stemsOfFile(state.currentId) || [], state.currentSlot || 'original', getInstrumentMode()));
    for (const p of parts) {
        const box = list.querySelector(`.track-mix[data-id="${CSS.escape(p.id)}"]`);
        if (!box) continue;
        const mute = box.querySelector('.mixer-mute-btn');
        const solo = box.querySelector('.mixer-solo-btn');
        mute.classList.toggle('active', !p.enabled); mute.setAttribute('aria-pressed', String(!p.enabled));
        const isSolo = p.enabled && parts.every((q) => q === p || !q.enabled) && parts.length > 1;
        solo.classList.toggle('active', isSolo); solo.setAttribute('aria-pressed', String(isSolo));
        box.classList.toggle('is-muted', !p.enabled);
        const locked = lockedNow.has(p.id);
        mute.disabled = locked; solo.disabled = locked;
        box.title = locked ? 'Unmute this in Full band' : '';
        const vol = box.querySelector('.mixer-volume');
        if (document.activeElement !== vol) vol.value = Math.round(p.level * 100);
        box.querySelector('.mixer-volume-badge').textContent = p.loading ? '…' : `${Math.round(p.level * 100)}%`;
    }
    const stems = stemsOfFile(state.currentId) || [];
    const slot = state.currentSlot || 'original';
    const muted = parts.filter((p) => !p.enabled).map((p) => p.id).sort().join('|');
    const standard = defaultMutedIds(stems, slot, getInstrumentMode()).sort().join('|');
    const levelled = parts.some((p) => p.level !== 1);
    const vocalBtn = $('afStemVocals');
    if (vocalBtn) {
        const ids = vocalPartIds(parts, stems);
        const allMuted = ids.length > 0 && ids.every((id) => parts.find((p) => p.id === id && !p.enabled));
        // The name stays "Mute vocals" (aria-pressed says whether it is on); the tooltip says what a press does
        vocalBtn.title = !ids.length ? NO_VOCALS_TITLE : allMuted ? 'Unmute vocals' : 'Mute vocals';
        vocalBtn.setAttribute('aria-pressed', String(allMuted));
        vocalBtn.classList.toggle('is-offer', !ids.length);
    }
    if ($('afStemReset')) $('afStemReset').disabled = muted === standard && !levelled;
    if ($('afStemLabel')) $('afStemLabel').textContent = `Stems for ${slotName(slot, getInstrumentMode())}`;
}

/** The parts that are voices: lead and backing vocals, by the instrument saved with the stem or by its name. */
function vocalPartIds(parts, stems) {
    return parts.filter((p) => {
        const meta = (stems || []).find((m) => m.audioId === p.id);
        return String(meta?.instrument || '').toLowerCase() === 'vocals' || /\b(vocals?|vox|voice|singers?)\b|\bb[\s-]?vocals?\b/i.test(`${meta?.label || ''} ${p.name || ''}`);
    }).map((p) => p.id);
}

const NO_VOCALS_TITLE = 'Mute vocals: needs stems made from the song’s audio';

/** No set with a vocal stem is playing: the toggle is not pressed, and says what a press does */
function resetVocals() {
    const vocalBtn = $('afStemVocals');
    if (!vocalBtn) return;
    vocalBtn.title = NO_VOCALS_TITLE;
    vocalBtn.setAttribute('aria-pressed', 'false');
    vocalBtn.classList.add('is-offer');
}

function onVocalsClick() {
    const parts = hasParts() ? state.source.parts() : [];
    const ids = parts.length ? vocalPartIds(parts, stemsOfFile(state.currentId) || []) : [];
    // Nothing to mute yet: the way to stems, the same one the Sound panel offers
    if (!ids.length) {
        window.dispatchEvent(new CustomEvent('majestictab:edit-sounds', { detail: { view: 'step', part: 'original' } }));
        return;
    }
    const muted = new Set(parts.filter((p) => !p.enabled).map((p) => p.id));
    const allMuted = ids.every((id) => muted.has(id));
    ids.forEach((id) => { if (allMuted) muted.delete(id); else muted.add(id); });
    // Muting the voices is a choice about the song, not the sound: carry it to the other parts too,
    // keeping whatever else each has muted.
    const songKey = getSongKey();
    const stems = stemsOfFile(state.currentId) || [];
    for (const other of otherSlots(state.currentSlot || 'original')) {
        const otherMuted = new Set(getMutedIds(songKey, other, stems, getInstrumentMode()));
        ids.forEach((id) => { if (allMuted) otherMuted.delete(id); else otherMuted.add(id); });
        setMutedIds(songKey, other, [...otherMuted]);
    }
    setStemMuted(muted);
}

async function setStemMuted(muted) {
    const source = state.source;
    if (!hasParts()) return;
    const slot = state.currentSlot || 'original';
    lockedMutedIds(stemsOfFile(state.currentId) || [], slot, getInstrumentMode()).forEach((id) => muted.add(id));
    setMutedIds(getSongKey(), slot, [...muted]);
    try { await applyMutes(source, muted); } catch (e) { setStatus(e.message); }
    renderStems();
}

function onStemClick(e) {
    const btn = e.target.closest('.mixer-toggle');
    const box = e.target.closest('.track-mix');
    if (!btn || !box || !hasParts()) return;
    const parts = state.source.parts();
    const muted = new Set(parts.filter((p) => !p.enabled).map((p) => p.id));
    const id = box.dataset.id;
    if (btn.classList.contains('mixer-mute-btn')) {
        if (muted.has(id)) muted.delete(id); else muted.add(id);
    } else if (btn.getAttribute('aria-pressed') === 'true') {
        muted.clear(); // a solo pressed again brings every stem back
    } else {
        parts.forEach((p) => { if (p.id !== id) muted.add(p.id); }); muted.delete(id);
    }
    setStemMuted(muted);
}

function onStemLevel(e) {
    const box = e.target.closest('.track-mix');
    if (!box || !e.target.classList.contains('mixer-volume') || !hasParts()) return;
    const level = Number(e.target.value) / 100;
    state.source.setPartLevel(box.dataset.id, level);
    setLevel(getSongKey(), state.currentSlot || 'original', box.dataset.id, level);
}

/** The current sound's own start: its default mutes and levels, or the person's choice for it. Used when the sound changes. */
async function reapplyMutes({ reset = false } = {}) {
    if (!hasParts()) return;
    const slot = state.currentSlot || 'original';
    const songKey = getSongKey();
    if (reset) { resetMutedIds(songKey, slot); resetLevels(songKey, slot); }
    const stems = stemsOfFile(state.currentId) || [];
    applyLevels(state.source, getLevels(songKey, slot));
    try { await applyMutes(state.source, getMutedIds(songKey, slot, stems, getInstrumentMode())); } catch (e) { setStatus(e.message); }
    renderStems();
}

function updatePlayIcon() {
    const icon = $('afPlayIcon');
    if (icon) icon.className = state.source?.isPlaying() ? 'bi-pause-fill' : 'bi-play-fill';
}

function updateRateButtons() {
    document.querySelectorAll('#afRates [data-af-rate]').forEach((b) => b.classList.toggle('active', Number(b.dataset.afRate) === state.rate));
}

export function startRelink(media) {
    state.relinkTarget = media;
    openFileInput($('afFileInput'));
}

// --- Panel & Exports -----------------------------------------------------------------------------------------------

/**
 * Playing a stem set and switching to the other sound keeps the same stem set: the new slot takes the set's lead file
 * (the sound then applies its own mutes) unless it already holds a file of its own that is not part of this set.
 * Returns true when the slot now holds the set.
 */
export function carryStemSetToSlot(slot) {
    const songKey = getSongKey();
    const id = state.currentId;
    if (!songKey || !id || !isSlot(slot) || slot === state.currentSlot) return false;
    const stems = stemsOfFile(id);
    if (!stems || (slot === 'solo' && !canSolo(stems, getInstrumentMode()))) return false;
    try {
        const held = keyStorage.getItem(SLOT_FILE_KEY(songKey, slot));
        if (held && held !== id && !stems.some((m) => m.audioId === held)) return false;
        keyStorage.setItem(SLOT_FILE_KEY(songKey, slot), id);
    } catch { return false; }
    return true;
}

export function setAudioFileSlot(slot) {
    if (!isSlot(slot)) return;
    state.currentSlot = slot;
    const songKey = getSongKey();
    const slotFileId = fileIdOfSlot(songKey, slot);
    const targetId = (slotFileId && state.files.some(f => f.id === slotFileId)) ? slotFileId : null;
    if (state.currentId !== targetId) {
        destroySource();
        state.currentId = targetId;
        if (targetId) ensureSource();
    } else {
        reapplyMutes(); // the same stems in the other sound: only what is muted changes
    }
    render();
}

export function setAudioFileRate(rate) {
    if (!Number.isFinite(rate)) return;
    state.rate = rate;
    state.source?.setRate(rate);
}

/** Shifts the recording with a transposed tab. */
export function setAudioFileTranspose(semitones) {
    state.transpose = semitones;
    state.source?.setTranspose?.(semitones);
}

/** Redraws the files in the list (the list shows them whichever sound is selected). */
export const renderAudioFileList = () => render();

export function renderAudioFile() {
    render();
    if (state.currentId && !state.source) ensureSource();
}

export function toggleAudioFilePanel(force = null) {
    toggleYouTubePanel(force);
}

/**
 * Called when a song is loaded: forget the previous song's file and list this song's. Called again with
 * `{ final: true }` once the score has been read and the song's key is its artist and title.
 */
export async function updateSongForAudioFile({ final = false } = {}) {
    if (!final) {
        state.songFinal = false;
        state.pendingAdds = [];
    } else {
        state.songFinal = true;
        const key = getSongKey();
        for (const add of state.pendingAdds) {
            if (add.key !== key) await relinkAudioFile(add.id, add.key, key);
        }
        state.pendingAdds = [];
    }
    destroySource();
    state.files = [];
    state.missing = [];
    state.currentId = null;
    setStatus('');
    await refreshFiles();
    updateGlobalAudioControls();
}

/**
 * Makes a set of stems added from loose files (addStems.js) the sound of both parts, as a pack of stems is: the lead's file is
 * the one both parts play. Its recording info (`stems`) is already saved.
 */
export async function adoptStemSet(leadMeta) {
    const songKey = getSongKey();
    try {
        keyStorage.setItem(SLOT_FILE_KEY(songKey, 'original'), leadMeta.id);
        keyStorage.setItem(SLOT_FILE_KEY(songKey, 'backing'), leadMeta.id);
        keyStorage.setItem(LAST_FILE_KEY(songKey), leadMeta.id);
    } catch { /* optional */ }
    await finishAdd(leadMeta);
}

export function initAudioFilePlayer() {
    if (!$('afFileList')) return;
    const input = $('afFileInput');

    $('afStemVocals')?.addEventListener('click', onVocalsClick);
    $('afStemReset')?.addEventListener('click', () => reapplyMutes({ reset: true }));
    $('afStemList')?.addEventListener('click', onStemClick);
    $('afStemList')?.addEventListener('input', onStemLevel);
    $('afStemList')?.addEventListener('dblclick', (e) => {
        if (!e.target.classList.contains('mixer-volume') || !hasParts()) return;
        e.target.value = '100';
        onStemLevel(e);
        renderStems();
    });
    input?.addEventListener('change', () => {
        const file = input.files?.[0];
        const relink = state.relinkTarget;
        state.relinkTarget = null;
        input.value = '';
        // This input only chooses a missing file again; new files come through Edit sounds (addAudioFile)
        if (file && relink) addFile(file, { relink });
    });
    $('afPlayBtn')?.addEventListener('click', () => playPauseAudioFile());
    window.addEventListener(SYNC_CHANGED_EVENT, () => render());

    // Another audio mode starting stops this one; another panel opening closes this one
    onTransportEvent((e) => { if (e.type === 'state' && e.playing) pauseAudioFile(); });
    // A restore or sync can bring files in
    window.addEventListener(AUDIO_FILES_CHANGED_EVENT, () => refreshFiles());
    // A host is told that guests cannot hear a local file
    const updateJamNote = () => { $('afJamNote').hidden = !isJamHosting(); };
    window.addEventListener(JAM_BRIDGE_EVENT, updateJamNote);
    updateJamNote();

    mountSyncRow({
        prefix: 'af',
        getSource: () => state.source,
        getMedia: () => (state.meta ? mediaOf(state.meta) : null),
        prepareSync: () => toggleYouTubePanel(false),
        getAudioData: async () => (state.currentId ? (await getAudioFile(state.currentId))?.data || null : null),
        subscribe: (cb) => syncListeners.add(cb)
    });
}
