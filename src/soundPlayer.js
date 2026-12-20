// soundPlayer.js
// The Original sound panel and a song's videos. The app does not play videos: a video is a reference to the recording a
// song's map was made on, kept with its map points. It is listed with the song, opens in the system browser, and its audio
// is added from a service or a file (audioSync/soundEdit.js), which carries the map over (audioSync/serviceAudio.js).
// What is left of the player's old surface (the "YouTube" functions below, `jamYouTubeControl`) answers as an
// unavailable player, so the callers that are still to be cleaned up keep working.
import { SLOTS, slotName, isSlot, partOfRole } from './audioSync/slots.js';
import { pauseSynthPlayer, clearSynthHighlights, toggleSynthPanel, toggleScoreOptionsPanel, isSynthPlaying } from './gpProcessor/gpPlayer.js';
import { showPanel, hidePanel, placePanel } from './utils/readerPanels.js';
import { listRecords, listOwnRecords, saveRecord, deleteRecord, mediaKey, setSiblingKeysResolver, SYNC_CHANGED_EVENT } from './audioSync/syncStore.js';
import { songHasLocalAudio, songHasLocalSlot, preferredSlot } from './audioSync/libraryAudio.js';
import { getInstrumentMode } from './utils/tuningUtils.js';
import { slotSourceKey } from './audioSync/slotKeys.js';
import { listHistory, rememberVideo, forgetVideo } from './audioSync/videoHistory.js';
import { listRecordingMeta, forgetRecordingMeta, getRecordingMeta, setRecordingMeta, roleAfterMove, orderRecordings, roleLabel, tracksNote } from './audioSync/recordingMeta.js';
import { showToast } from './utils/toast.js';
import { updateGlobalRewindButton, setActiveAudioMode } from './utils/navigationUtils.js';
import { setActiveLibraryId } from './folderLibraryPath.js';
import { keyStorage, pathVideos, pathMoveVideo, pathRemoveVideo } from './folderLibraryPlayer.js';
import { playerState, getSongKey, parseSongInfo, rememberSongKey, siblingSongKeys } from './songState.js';

// --- The player is gone: these answer as one that has nothing to play -----------------------------------------------

export const getVideoInfo = () => null;   // no title lookup: a row says what the pack called the recording
export const onYouTubeEvent = () => () => {};
export const pauseYouTube = () => {};
export const playPauseYouTube = () => {};
export const rewindYouTubeToBeginning = () => {};
export const rewindYouTube10Seconds = () => {};
export const scheduleOriginalVideo = () => {};
export const isYouTubeAvailable = () => false;
export const isYouTubePlaying = () => false;
export const unloadYouTubeIfIdle = () => {};
export const showYouTubeSource = () => {};
export const setYouTubePlaybackRate = () => {};
export const removeYouTubeVideo = () => {};
export const jamYouTubeControl = {
    setMuted() {},
    snapshot: () => ({ videoId: null, playing: false, buffering: false, timeSec: 0, durationSec: 0, rate: 1 }),
    hasPlayed: () => false,
    load() {},
    play() {},
    pause() {},
    seek() {},
    setRate() {}
};

/** The part a press on a recording row or a part's radio makes the active one. */
export function setYouTubeTrackMode(mode) {
    if (!isSlot(mode)) return;
    if (playerState.trackMode !== mode) { playerState.trackMode = mode; playerState.currentVideoId = null; }
    applySyncedDefaults();
    renderSyncedVideos();
}

// --- A song's videos ---------------------------------------------------------------------------------------------------

/**
 * Extract YouTube Video ID from various URL formats
 */
export function extractVideoId(urlOrText) {
    if (!urlOrText) return null;
    const text = urlOrText.trim();
    
    // Direct 11-char ID (e.g. yW8nBlZZvxM)
    if (/^[a-zA-Z0-9_-]{11}$/.test(text)) {
        return text;
    }
    
    // Standard watch URL: youtube.com/watch?v=ID, youtu.be/ID, embed/ID, music.youtube.com/watch?v=ID
    const watchMatch = text.match(/(?:youtube(?:-nocookie)?\.com\/(?:watch\?.*v=|embed\/|v\/|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i);
    if (watchMatch) {
        return watchMatch[1];
    }
    
    return null;
}

/**
 * Key for localStorage caching of video IDs per song and mode
 */
function getStorageKey(mode = playerState.trackMode) {
    return `yt_track_${encodeURIComponent(getSongKey().toLowerCase())}_${mode}`;
}

/**
 * Adds a video, by its link or ID, to the part that is open (Edit sounds switches to it first): it goes onto that part's
 * list of videos. It is a reference only; its audio is added separately.
 */
export function addVideo(typed) {
    const videoId = extractVideoId(String(typed || ''));
    const songKey = getSongKey();
    if (!videoId || !songKey) return;
    keyStorage.setItem(getStorageKey(), videoId);
    markUserPick();
    const synced = new Set(getSyncedVideos().map((v) => v.videoId));
    rememberVideo(songKey, playerState.trackMode, videoId, (vid) => synced.has(vid));
    showToast('Added to the list of videos');
    window.dispatchEvent(new CustomEvent(VIDEO_LIST_CHANGED_EVENT));
}

/**
 * YouTube videos this specific tab has sync points for (newest first).
 */
export function getSyncedVideos() {
    try {
        return listRecords(getSongKey() || '')
            .filter(r => r.media.kind === 'youtube' && r.points.length)
            .map(r => ({
                videoId: r.media.videoId,
                // The source tags a video with a feature (backing, solo, alternative); no tag means the original recording
                kind: /feature (\w+)/.exec(r.media.label || '')?.[1] || pathVideos(getSongKey())?.find((v) => v.videoId === r.media.videoId)?.part || 'original',
                label: r.media.label || '',
                count: r.points.length,
                updatedAt: r.updatedAt || 0,
                own: !r.borrowed,
                mappingStale: r.mappingStale === true,
                borrowedFrom: r.borrowed ? r.borrowedFrom : null,
                borrowedFromTab: r.borrowed ? (siblingSongKeys().find((e) => e.key === r.borrowedFrom)?.tabName || '') : '',
                key: getSongKey(),
                media: r.media,
                points: r.points,
                origin: r.media.origin || null
            }));
    } catch { return []; }
}

// A tab with no sync points of its own for a recording shows the song's other tabs' points (read through, never copied).
setSiblingKeysResolver((songKey) => {
    const own = getSongKey() || '';
    if (!own || String(songKey).toLowerCase() !== own.toLowerCase()) return [];
    return siblingSongKeys().map((e) => e.key);
});

/**
 * Available synced videos on sibling tabs of the same library song.
 */
export async function getSiblingSyncedVideos() {
    const own = getSongKey() || '';
    if (!playerState.librarySongId) return [];
    const ownRecords = listOwnRecords(own);
    const siblingEntries = [];

    // From remembered score keys
    siblingSongKeys().forEach(e => siblingEntries.push(e));

    const seenKeys = new Set();
    const out = [];

    for (const sib of siblingEntries) {
        const k = (sib.key || '').toLowerCase();
        if (!k || k === own.toLowerCase() || seenKeys.has(k)) continue;
        seenKeys.add(k);

        const records = listRecords(sib.key);
        for (const r of records) {
            const rKey = mediaKey(r.media);
            if (rKey && r.points?.length) {
                if (ownRecords.some(o => mediaKey(o.media) === rKey)) continue;
                if (out.some(o => o.mediaKey === rKey)) continue;
                const isLocal = r.media.kind === 'local';

                out.push({
                    mediaKey: rKey,
                    isLocal,
                    name: isLocal ? (r.media.name || 'Audio file') : '',
                    videoId: isLocal ? null : r.media.videoId,
                    kind: isLocal ? 'original' : (/feature (\w+)/.exec(r.media.label || '')?.[1] || 'original'),
                    label: r.media.label || '',
                    count: r.points.length,
                    media: r.media,
                    points: r.points,
                    originSongKey: sib.key,
                    originTabName: sib.tabName || sib.filename || sib.key,
                    originSourceWebsite: sib.sourceWebsite || null,
                    originSourceUrl: sib.sourceUrl || null
                });
            }
        }
    }

    return out;
}

/**
 * Copy one synced video + sync points from a sibling tab to this tab file, recording origin.
 */
export function copySyncedVideoFromSibling(siblingVideo) {
    if (!siblingVideo || !getSongKey()) return false;
    const origin = {
        fromSongKey: siblingVideo.originSongKey,
        fromTabName: siblingVideo.originTabName,
        fromSourceWebsite: siblingVideo.originSourceWebsite || null,
        copiedAt: Date.now()
    };
    const media = { ...siblingVideo.media, origin };
    const record = saveRecord(getSongKey(), media, siblingVideo.points);
    if (!record) return false;
    if (siblingVideo.isLocal) {
        // The file itself is shared: link it to this song so it plays here when it is on this device
        import('./audioSync/audioFileStore.js')
            .then(({ linkAudioFile }) => linkAudioFile(media.audioId, getSongKey()))
            .catch(() => { /* not on this device: it shows as a file to relink */ })
            .finally(() => {
                window.dispatchEvent(new CustomEvent('audiofiles:changed'));
                window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
            });
    } else {
        rememberVideo(getSongKey(), partOfRole(siblingVideo.kind), siblingVideo.videoId);
        window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    }
    return true;
}

/**
 * Delete synced videos & associated sync points from this tab, supporting multi-select deletion.
 */
export function deleteSyncedVideos(videoIds) {
    if (!Array.isArray(videoIds) || !videoIds.length || !getSongKey()) return 0;
    const records = listOwnRecords(getSongKey());
    let deletedCount = 0;
    for (const r of records) {
        if (r.media?.kind === 'youtube' && videoIds.includes(r.media.videoId)) {
            deleteRecord(getSongKey(), r.media);
            deletedCount++;
            for (const mode of SLOTS) {
                if (keyStorage.getItem(getStorageKey(mode)) === r.media.videoId) keyStorage.removeItem(getStorageKey(mode));
            }
        }
    }
    if (deletedCount > 0) {
        window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
        renderSyncedVideos();
    }
    return deletedCount;
}

/** The synced video to use for a track mode: backing for Backing, solo for Solo, the untagged original for Original. */
function pickSyncedVideo(mode) {
    const videos = getSyncedVideos();
    return videos.find(v => v.kind === mode) || null;
}

const pickMarkerKey = (mode) => `yt_pick_${encodeURIComponent(getSongKey().toLowerCase())}_${mode}`;
function markUserPick(mode = playerState.trackMode) {
    try { keyStorage.setItem(pickMarkerKey(mode), '1'); } catch { /* optional */ }
}

/**
 * When a song gets sync points (a tab download), a video the user did not choose becomes the saved video of its part. A
 * video the user chose is kept.
 */
export function applySyncedDefaults() {
    if (!getSongKey()) return;
    const synced = new Set(getSyncedVideos().map(v => v.videoId));
    for (const mode of SLOTS) {
        const pick = pickSyncedVideo(mode);
        if (!pick) continue;
        const saved = keyStorage.getItem(getStorageKey(mode));
        const userPicked = !!keyStorage.getItem(pickMarkerKey(mode));
        if (!(saved && (synced.has(saved) || userPicked))) keyStorage.setItem(getStorageKey(mode), pick.videoId);
    }
}

/** Whether the song has sync points on something that plays (a file or the file's own audio): points on a video alone do not. */
const hasPlayableSync = (songKey) => listRecords(songKey).some((r) => r.points.length && r.media.kind !== 'youtube');

export const VIDEO_LIST_CHANGED_EVENT = 'majestictab:video-list-changed';

/**
 * The videos to offer for a slot: the ones remembered, the saved one, and the ones with sync points for this tab. Each
 * carries its own sync points (count) and, when a pack described it, its `meta` (role, label, tracks). Ordered by role
 * first (see recordingMeta.js orderRecordings), then the pack's order, then most recently used.
 */
export function getVideoChoices(slot = playerState.trackMode) {
    const songKey = getSongKey();
    if (!songKey) return [];
    const byId = new Map();
    const add = (videoId, at, extra = {}) => {
        const prev = byId.get(videoId) || { videoId, lastUsedAt: 0, count: 0 };
        byId.set(videoId, { ...prev, ...extra, lastUsedAt: Math.max(prev.lastUsedAt, at || 0) });
    };
    listHistory(songKey, slot).filter((e) => !(slot === 'original' && listRecordingMeta(songKey)[mediaKey({ kind: 'youtube', videoId: e.videoId })]?.role === 'solo')).forEach((e) => add(e.videoId, e.lastUsedAt));
    const saved = keyStorage.getItem(getStorageKey(slot));
    if (saved) add(saved, 1);
    // A video with map points joins the part its source tagged it for, unless the person has put it in a part (a part's remembered
    // videos or saved one): then it is listed there only, so a mapped Backing video is not also under Full band
    // Failing both, the pack's role for it (a pack's backing video has no source tag in its label), then the source's tag
    const roles = listRecordingMeta(songKey);
    const roleOf = (videoId) => roles[mediaKey({ kind: 'youtube', videoId })]?.role;
    // (a solo recording listed under Full band is from before Solo was a part of its own: its role places it)
    const placed = (videoId) => SLOTS.filter((s) => listedIn(songKey, s, videoId) && !(s === 'original' && roleOf(videoId) === 'solo'));
    // A folder library song says each video's part itself (the recording's role in song.json): it lists them, mapped or not
    const own = new Map((pathVideos(songKey) || []).map((v) => [v.videoId, v.part]));
    own.forEach((part, videoId) => {
        const where = placed(videoId);
        if (where.length ? where.includes(slot) : part === slot) add(videoId, 0);
    });
    getSyncedVideos().filter((v) => {
        const where = placed(v.videoId);
        if (where.length) return where.includes(slot);
        if (own.has(v.videoId)) return own.get(v.videoId) === slot;
        return partOfRole(roleOf(v.videoId) || v.kind) === slot;
    }).forEach((v) => add(v.videoId, v.updatedAt, { count: v.count, origin: v.origin }));
    const metas = listRecordingMeta(songKey);
    return orderRecordings([...byId.values()], (c) => mediaKey({ kind: 'youtube', videoId: c.videoId }), metas, (a, b) => b.lastUsedAt - a.lastUsedAt)
        .map(({ item, meta, nested }) => ({ ...item, ...(meta ? { meta } : {}), ...(nested ? { nested: true } : {}) }));
}

const videoTitle = (id, meta) => meta?.label || `Video ${id}`;
const videoSubline = (count, meta) => [roleLabel(meta), tracksNote(meta), count ? `Mapped · ${count} ${count === 1 ? 'point' : 'points'}` : 'Not mapped'].filter(Boolean).join(' · ');

/** A row for a video: it opens the video's page in Edit sounds, where it can be opened in the browser or given its audio. */
function videoRow({ videoId, count, meta, nested }) {
    const row = document.createElement('div');
    row.className = nested ? 'vrow vrow-nested' : 'vrow';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot';
    btn.dataset.videoId = videoId;
    const t = document.createElement('span'); t.className = 't';
    const b = document.createElement('b'); b.textContent = videoTitle(videoId, meta);
    const sub = document.createElement('span'); sub.textContent = videoSubline(count, meta);
    t.appendChild(b);
    t.appendChild(sub);
    btn.appendChild(t);
    row.appendChild(btn);
    return row;
}

/** The list of videos in the Original panel (and the copy picker). Not async work for the caller to wait on. */
export function renderSyncedVideos() {
    if (!drawSyncedVideos()) return;
    // The Sound panel lists every part's videos from its own rows: tell it, since this list may be empty (hidden) and then changes nothing it watches
    window.dispatchEvent(new CustomEvent(VIDEO_LIST_CHANGED_EVENT));
}

/** Draws the list without announcing it, so a listener of VIDEO_LIST_CHANGED_EVENT can redraw without starting the event again. False when the list is not in the page. */
function drawSyncedVideos() {
    const wrap = document.getElementById('ytVideoSection');
    const list = document.getElementById('ytVideoList');
    if (!wrap || !list) return false;
    const choices = getVideoChoices();
    wrap.hidden = choices.length === 0;
    list.textContent = '';
    choices.forEach((c) => list.appendChild(videoRow(c)));
    return true;
}

/** Removes a video from the list, and its sync points with it; if it was the current one, the next most recent takes over. */
/** Whether a part still lists the video: in its remembered videos or as the one it has saved. */
function listedIn(songKey, slot, videoId) {
    return listHistory(songKey, slot).some((e) => e.videoId === videoId) || keyStorage.getItem(getStorageKey(slot)) === videoId;
}

/**
 * Removes one listing: the video in one part. The same video in the other part is its own listing and stays. Its map points
 * belong to the video, so a listing that shows them (the part the points are tagged for) takes the second press first, and
 * deleting them is what removes that listing; the pack's description of the recording goes only when no part lists it any more.
 */
export async function removeVideoChoice(videoId, slot = playerState.trackMode) {
    const songKey = getSongKey();
    if (!songKey || !videoId) return;
    if (pathVideos(songKey)) {   // folder library: the song itself is written first, then the list follows it
        const out = await pathRemoveVideo(songKey, videoId, slot);
        if (!out.ok) { if (out.reason === 'in-pack') showToast('This video is part of a music pack and cannot be removed', 'error'); renderSyncedVideos(); return; }
        if (getSongKey() !== songKey) return;
        forgetVideo(songKey, slot, videoId);
        if (!SLOTS.some((other) => getVideoChoices(other).some((c) => c.videoId === videoId))) forgetRecordingMeta(songKey, { kind: 'youtube', videoId });
        afterListingGone();
        return;
    }
    forgetVideo(songKey, slot, videoId);
    if (keyStorage.getItem(getStorageKey(slot)) === videoId) keyStorage.removeItem(getStorageKey(slot));
    const shownWithPoints = getVideoChoices(slot).find((c) => c.videoId === videoId)?.count > 0;
    if (shownWithPoints) deleteRecord(songKey, { kind: 'youtube', videoId });
    if (!SLOTS.some((other) => listedIn(songKey, other, videoId))) forgetRecordingMeta(songKey, { kind: 'youtube', videoId });
    afterListingGone();
}

/** A part lost a video: tell the views. */
function afterListingGone() {
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    renderSyncedVideos();
}

/**
 * Moves a video to another part. Its map points belong to the video and go with it. A pack's
 * description of it (role) follows the part, so the list does not put it back.
 */
export async function moveVideoChoice(videoId, from, to) {
    const songKey = getSongKey();
    if (!songKey || !videoId || !isSlot(to) || to === from) return;
    if (pathVideos(songKey)?.some((v) => v.videoId === videoId)) {
        const out = await pathMoveVideo(songKey, videoId, from, to);
        if (!out.ok || getSongKey() !== songKey) { renderSyncedVideos(); return; }
    }
    const synced = new Set(getSyncedVideos().map((v) => v.videoId));
    forgetVideo(songKey, from, videoId);
    rememberVideo(songKey, to, videoId, (vid) => synced.has(vid));
    if (keyStorage.getItem(getStorageKey(from)) === videoId) {
        keyStorage.removeItem(getStorageKey(from));
        if (!keyStorage.getItem(getStorageKey(to))) keyStorage.setItem(getStorageKey(to), videoId);
    }
    const media = { kind: 'youtube', videoId };
    const prev = getRecordingMeta(songKey, media);
    if (prev) setRecordingMeta(songKey, media, { ...prev, role: roleAfterMove(prev.role, to) });
    afterListingGone();
}

/** A press on a video row opens the video's page in Edit sounds. `slot` is the part whose list the row is in. */
export function handleVideoListClick(e, slot = playerState.trackMode) {
    const row = e.target.closest('[data-video-id]');
    if (row) window.dispatchEvent(new CustomEvent('majestictab:edit-sounds', { detail: { view: 'detail', kind: 'video', id: row.dataset.videoId, part: slot } }));
}

/** The remembered videos a part lists, whichever part is active. */
export function partVideos(slot) {
    const choices = getVideoChoices(slot);
    const current = keyStorage.getItem(getStorageKey(slot)) || (slot === playerState.trackMode ? playerState.currentVideoId : null);
    // A video a pack gave a role belongs to the part that role is for, even when it was also played in the other slot
    return choices.filter((c) => !c.meta?.role || partOfRole(c.meta.role) === slot || c.videoId === current)
        .map((c) => ({ ...c, title: videoTitle(c.videoId, c.meta), detail: videoSubline(c.count, c.meta), current }));
}

/** The rows for one part's videos; the Sound panel lists every part at once. */
export function buildVideoRows(slot) {
    return partVideos(slot).map((c) => videoRow(c));
}

function initVideoList() {
    document.getElementById('ytVideoList')?.addEventListener('click', (e) => handleVideoListClick(e));
    window.addEventListener(SYNC_CHANGED_EVENT, () => renderSyncedVideos());
    window.addEventListener(VIDEO_LIST_CHANGED_EVENT, () => drawSyncedVideos());
}

// --- The Original sound panel -------------------------------------------------------------------------------------------

/**
 * Update the YouTube iframe or prompt UI based on current video ID.
 * `videoId` forces a video without saving it for this song (Jam Mode).
 */
/**
 * Is the slot's recording a local file (or the file's own audio) rather than a video? Then the player leaves YouTube alone:
 * no loading, no sheet, until the person adds or picks a video in the Original audio panel.
 */
function slotUsesOwnAudio(mode = playerState.trackMode) {
    const key = getSongKey();
    if (!key) return false;
    let source = null;
    try { source = keyStorage.getItem(slotSourceKey(key, mode)); } catch { /* optional */ }
    if (source === 'local' || source === 'embedded') return true;
    return source !== 'youtube' && songHasLocalSlot(key, mode);
}

function updatePanelTitle() {
    renderSyncedVideos();
    const titleEl = document.getElementById('ytPanelTitle');
    const promptTitle = document.getElementById('ytPromptTitle');

    const songLabel = [playerState.artist, playerState.title].filter(Boolean).join(' - ') + ' song';
    const third = slotName('solo', getInstrumentMode());
    const modeLabel = { original: 'Original', backing: 'Backing Track', solo: third }[playerState.trackMode];
    if (titleEl) {
        titleEl.textContent = `${songLabel} (${modeLabel})`;
    }

    if (promptTitle) {
        promptTitle.textContent = `${songLabel} (${modeLabel})`;
    }
}

export function updateYouTubePanelPosition() {
    const panel = document.getElementById('ytDropdownPanel');
    if (!panel || !playerState.isOpen) return;
    // Like the other menus: under the Sound word (phones turn it into a sheet in CSS)
    panel.classList.remove('popup-from-bottom');
    placePanel(panel, document.getElementById('soundToggleBtn'));
}

/**
 * Toggle the dropdown panel open/closed
 */
export function toggleYouTubePanel(forceState = null) {
    const panel = document.getElementById('ytDropdownPanel');
    const toggleBtn = document.getElementById('ytToggleBtn');
    const mobileBtn = document.getElementById('mobileYtToggleBtn');
    const chevron = document.getElementById('ytPillChevron');
    if (!panel) return;

    const newState = forceState !== null ? forceState : !playerState.isOpen;
    playerState.isOpen = newState;

    if (newState) {
        setActiveAudioMode('youtube');
        // Ensure Synth / SoundFont panel and Score Options panel are closed and synth playback paused when opening the panel
        toggleSynthPanel(false);
        toggleScoreOptionsPanel(false);
        document.getElementById('pdfBookmarksPanelCloseBtn')?.click();
        pauseSynthPlayer();
        clearSynthHighlights();
        updateYouTubePanelPosition();
        showPanel(panel, 'block');
        if (chevron) chevron.className = 'bi-chevron-up ms-1';
        toggleBtn?.classList.add('active');
        mobileBtn?.classList.add('active');
    } else {
        hidePanel(panel);
        panel.classList.remove('popup-from-bottom');
        if (chevron) chevron.className = 'bi-chevron-down ms-1';
        toggleBtn?.classList.remove('active');
        mobileBtn?.classList.remove('active');
    }
}

function updatePlaybackControls() {
    updateGlobalRewindButton();
}

/**
 * Called when a new file or score metadata is loaded in the app
 */
/**
 * Called when a new file or score metadata is loaded in the app
 */
export function updateActiveSong({
    filename = '',
    fileSize = 0,
    scoreTitle = '',
    scoreArtist = '',
    librarySongId = null,
    tabName = '',
    sourceWebsite = null,
    sourceUrl = null,
    packId = null,
    tabId = null,
    libraryBook = false
} = {}) {
    const { artist, title } = parseSongInfo(filename, scoreTitle, scoreArtist);

    playerState.artist = artist;
    playerState.title = title;
    playerState.filename = filename;
    playerState.fileSize = fileSize;
    playerState.librarySongId = librarySongId || null;
    setActiveLibraryId(librarySongId);
    playerState.tabId = tabId || null;
    playerState.packId = packId || null;
    playerState.libraryBook = Boolean(libraryBook);
    playerState.tabName = tabName || filename || '';
    playerState.sourceWebsite = sourceWebsite || null;
    playerState.sourceUrl = sourceUrl || null;
    rememberSongKey(playerState.librarySongId, getSongKey(), {
        filename: playerState.filename,
        tabName: playerState.tabName,
        sourceWebsite: playerState.sourceWebsite,
        sourceUrl: playerState.sourceUrl
    });
    playerState.currentVideoId = null;

    // A new song ensures the sound menu is closed
    toggleYouTubePanel(false);

    // Show YouTube toggle button in audio source pill
    const ytBtn = document.getElementById('ytToggleBtn');
    if (ytBtn) {
        ytBtn.style.display = 'inline-flex';
    }

    // Synced videos become the saved video of their part
    applySyncedDefaults({ reload: false });

    // The part last used for this song, else the default one, among those with something to play
    playerState.trackMode = preferredSlot(getSongKey());

    // A song with sync points or a local audio file opens on its recording; otherwise the synth is selected
    setActiveAudioMode(hasPlayableSync(getSongKey()) || songHasLocalAudio(getSongKey()) ? 'real' : 'synth');

    updatePlaybackControls();

    // Default to Original Song radio (checked)
    const slotRadio = document.getElementById({ original: 'ytTrackOriginal', backing: 'ytTrackBacking', solo: 'ytTrackSolo' }[playerState.trackMode]);
    if (slotRadio) {
        slotRadio.checked = true;
    }

    updatePanelTitle();
}

/** Wires the Sound panel: its buttons, the part radios and the video list. */
export function initYouTubePlayer() {
    const toggleBtn = document.getElementById('ytToggleBtn');
    const closeBtn = document.getElementById('ytPanelCloseBtn');

    toggleBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        pauseSynthPlayer();
        clearSynthHighlights();
        toggleYouTubePanel();
    });
    window.addEventListener('resize', () => { if (playerState.isOpen) updateYouTubePanelPosition(); });
    closeBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleYouTubePanel(false);
    });

    initVideoList();

    // Initialize synced videos management and copy modals
    import('./audioSync/syncedVideosModal.js').then(({ initSyncedVideosModals }) => {
        initSyncedVideosModals();
    }).catch(() => {});

    for (const [id, mode] of [['ytTrackOriginal', 'original'], ['ytTrackBacking', 'backing'], ['ytTrackSolo', 'solo']]) {
        document.getElementById(id)?.addEventListener('change', (e) => { if (e.target.checked) setYouTubeTrackMode(mode); });
    }

    // Sync points can arrive after the song opened (a tab fetched with its sync data attaches them once the score is
    // ready). Until something has played, the sound the transport will use follows them: the Original recording.
    window.addEventListener(SYNC_CHANGED_EVENT, () => {
        if (!getSongKey() || isSynthPlaying()) return;
        applySyncedDefaults();
        if (hasPlayableSync(getSongKey()) || songHasLocalAudio(getSongKey())) setActiveAudioMode('real');
        updatePlaybackControls();
    });

    updatePlaybackControls();
}
