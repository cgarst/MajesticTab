// soundPlayer.js
// Collapsible YouTube / Backing Track player integrated into top bar
import { SLOTS, SLOT_NAME, isSlot, otherSlots, partOfRole } from './audioSync/slots.js';
import { pauseSynthPlayer, clearSynthHighlights, toggleSynthPanel, toggleScoreOptionsPanel, isSynthPlaying } from './gpProcessor/gpPlayer.js';
import { showPanel, hidePanel, placePanel } from './utils/readerPanels.js';
import { getMasterVolume, onMasterVolume } from './utils/masterVolume.js';
import { isReaderLoading } from './utils/loadingCard.js';
import { songHasSyncPoints, listRecords, listOwnRecords, saveRecord, deleteRecord, mediaKey, setSiblingKeysResolver, SYNC_CHANGED_EVENT } from './audioSync/syncStore.js';
import { songHasLocalAudio, songHasLocalSlot, preferredSlot } from './audioSync/libraryAudio.js';
import { slotSourceKey } from './audioSync/slotKeys.js';
import { listHistory, rememberVideo, forgetVideo } from './audioSync/videoHistory.js';
import { listRecordingMeta, forgetRecordingMeta, getRecordingMeta, setRecordingMeta, roleAfterMove, orderRecordings, roleLabel, tracksNote } from './audioSync/recordingMeta.js';
import { showToast } from './utils/toast.js';
import { updateGlobalRewindButton, setActiveAudioMode } from './utils/navigationUtils.js';
import { packSongKey, plainSongKey } from './mpakSession.js';
import { ownSongKey, looseFileKey } from './songKey.js';
import { pathLibrary, setActiveLibraryId } from './folderLibraryPath.js';
import { pathPlayerKey, keyStorage, pathVideos, pathVideoSharesRecording, pathMoveVideo, pathRemoveVideo } from './folderLibraryPlayer.js';
import { isRemoveMode, setRecordingsPresent, REC_REMOVE_MODE_EVENT } from './audioSync/removeMode.js';
import { showSheet, closeSheet, resetPeek, isVideoShown, visibleVideoRect, onSheetChange, onSheetMove, onSheetTransition, initYtSheet } from './ytSheet.js';

let activeSearchController = null;

export let playerState = {
    isOpen: false,
    trackMode: 'original', // Default to 'original' (left button)
    artist: '',
    title: '',
    filename: '',
    customQueries: { original: '', backing: '', solo: '' },
    customQuery: '',
    currentVideoId: null,
    currentTime: 0,
    duration: 0, // seconds, as the embed reports it
    isPlaying: false,
    hasStarted: false,
    isSearching: false,
    playbackRate: 1
};

// --- Jam Mode hooks ---------------------------------------------------------
// Jam code follows what the iframe actually reports (playerState.isPlaying is set
// optimistically before the video starts) and drives the player via jamYouTubeControl.
const youTubeListeners = new Set();
let reportedState = -1; // last YouTube player state: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued
let reportedPlaying = false;
let iframePlayed = false; // the current embed has reported playing (autoplay is no longer gated)
// Title and channel of each video, as the player itself reports them (infoDelivery's videoData), for the panel
const videoInfo = new Map();
export const getVideoInfo = (videoId) => videoInfo.get(videoId) || null;
function captureVideoData(info) {
    const vd = info?.videoData;
    if (!vd || !(vd.title || vd.author)) return;
    const id = vd.video_id || playerState.currentVideoId;
    const prev = id ? videoInfo.get(id) : null;
    const next = { title: vd.title || prev?.title || '', author: vd.author || prev?.author || '' };
    if (!id || (prev && prev.title === next.title && prev.author === next.author)) return;
    videoInfo.set(id, next);
    updateFoundVideo();
    emitYouTubeEvent('info', { videoId: id, ...next });
}
// The title and channel come from YouTube's oEmbed page (works before the player has loaded, and on every platform; the
// player's own report, above, fills in or corrects it). Remembered, so the panel can name the video offline.
const infoLookups = new Set();
export async function lookupVideoInfo(videoId) {
    if (!videoId || videoInfo.has(videoId) || infoLookups.has(videoId)) return;
    try {
        const cached = JSON.parse(localStorage.getItem(`yt_info_${videoId}`) || 'null');
        if (cached && (cached.title || cached.author)) { videoInfo.set(videoId, cached); updateFoundVideo(); emitYouTubeEvent('info', { videoId, ...cached }); return; }
    } catch { /* optional */ }
    infoLookups.add(videoId);
    try {
        const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`);
        if (!res.ok) return;
        const j = await res.json();
        const info = { title: j.title || '', author: j.author_name || '' };
        if (!info.title && !info.author) return;
        videoInfo.set(videoId, info);
        try { localStorage.setItem(`yt_info_${videoId}`, JSON.stringify(info)); } catch { /* optional */ }
        updateFoundVideo();
        emitYouTubeEvent('info', { videoId, ...info });
    } catch { /* offline or blocked: the player's own report may still fill it in */ } finally {
        infoLookups.delete(videoId);
    }
}

// The list of remembered videos names each one by its title and channel as they arrive (it also shows the current video)
function updateFoundVideo() {
    const section = document.getElementById('ytVideoSection');
    if (section && !section.hidden) renderSyncedVideos();
}

let sheetClosedAt = 0; // when the person last closed the video sheet
let timeReportedAt = 0; // performance.now() at which playerState.currentTime was sampled

/** Subscribe to 'video' | 'state' | 'time' | 'rate' events. Returns an unsubscribe function. */
export function onYouTubeEvent(cb) {
    youTubeListeners.add(cb);
    return () => youTubeListeners.delete(cb);
}

function emitYouTubeEvent(type, detail = {}) {
    youTubeListeners.forEach((cb) => {
        try { cb({ type, ...detail }); } catch (e) { console.error('[YouTube] listener error:', e); }
    });
}

/** `source`: 'user' (picked in the panel), 'auto' (saved or searched), 'song' (reset on file load) or 'jam'. */
function setVideoId(videoId, source) {
    if (playerState.currentVideoId === videoId) return;
    playerState.currentVideoId = videoId;
    playerState.videoSource = source;
    playerState.duration = 0;
    updateFoundVideo();
    lookupVideoInfo(videoId);
    // A video the person picked or pasted is remembered at once; one that was only found by search, when it plays
    if (videoId && source === 'user') rememberCurrentVideo();
    // A new video opens the sheet fully again; lowering it was a choice about the one before.
    resetPeek();
    // A new (or no) embed: the old iframe won't report that it stopped.
    iframePlayed = false;
    reportedPlaying = false;
    reportedState = -1;
    emitYouTubeEvent('video', { videoId, source });
}

function reportYouTubeState(state) {
    const wasBuffering = reportedState === 3;
    reportedState = state;
    if (state === 3) {
        // buffering: keep the previous playing / paused state, but tell audio sync, which holds the cursor until
        // the clock is real again (a seek buffers)
        emitYouTubeEvent('state', { playing: reportedPlaying, buffering: true, timeSec: currentYouTubeTime() });
        return;
    }
    const playing = state === 1;
    if (playing) iframePlayed = true;
    if (playing) rememberCurrentVideo();
    // Playing means on the screen. Anything that started the video without opening the sheet (a Jam host, sync) opens
    // it here. A late report right after the person closed it is ignored, since closing paused the video.
    if (playing && !isVideoShown() && performance.now() - sheetClosedAt > 2500) {
        showSheet();
    }
    if (playing !== reportedPlaying) {
        reportedPlaying = playing;
        emitYouTubeEvent('state', { playing, timeSec: playerState.currentTime });
    } else if (wasBuffering) {
        // Buffering ended with no change of state: the cursor was held while it lasted, so let it go on
        emitYouTubeEvent('state', { playing, timeSec: playerState.currentTime });
    }
}

function currentYouTubeTime() {
    if (reportedState !== 1 || !timeReportedAt) return playerState.currentTime || 0;
    const elapsed = Math.min(2000, Math.max(0, performance.now() - timeReportedAt));
    return (playerState.currentTime || 0) + elapsed / 1000 * (playerState.playbackRate || 1);
}

// macOS and iOS native shells play YouTube in a native webview overlaid on the iframe slot,
// because the shell origin (tauri://localhost) is rejected by embeds (error 153).
function isNativeOverlayPlayer() {
    return Boolean(window.__TAURI__) && /Macintosh|iPhone|iPad|iPod/.test(navigator.userAgent);
}

// The Linux and other desktop shells run the app at tauri://localhost, which YouTube also rejects with error 153 (it
// needs an http(s) referrer). They embed the player through a relay page on the website, which frames YouTube under
// its own https origin and passes the player's messages both ways (docs/youtube-player.html).
const YOUTUBE_RELAY_URL = 'https://majestictab.zathu.net/youtube-player.html';
function needsYouTubeRelay() {
    return window.location.protocol === 'tauri:' && !isNativeOverlayPlayer();
}

function sendYouTubeMessage(iframe, message) {
    if (isNativeOverlayPlayer()) {
        window.__TAURI__.core.invoke('youtube_player_command', { message }).catch(() => {});
        return;
    }
    iframe?.contentWindow?.postMessage(JSON.stringify(message), '*');
}

function applyYouTubeVolume() {
    const iframe = document.getElementById('ytIframe');
    if (iframe?.dataset.loaded !== 'true') return;
    sendYouTubeMessage(iframe, { event: 'command', func: 'setVolume', args: [Math.round(getMasterVolume() * 100)] });
}
onMasterVolume(applyYouTubeVolume);

// The native player ignores an update while its slot is hidden or still zero-sized (the panel is opening), so a
// request to autoplay is kept until an update that is actually shown has carried it.
let nativeAutoplayPending = false;

function syncNativeMacPlayerBounds(autoplay = false) {
    if (!isNativeOverlayPlayer()) return;
    if (autoplay) nativeAutoplayPending = true;

    const iframe = document.getElementById('ytIframe');
    // The native view covers the visible part of the video sheet: all of it, or the slice that is left when the
    // person has lowered the sheet (the player keeps its full height inside that view). Never off-screen or tiny.
    const rect = visibleVideoRect();
    const visible = Boolean(
        isVideoShown() &&
        playerState.currentVideoId &&
        iframe?.dataset.loaded === 'true' &&
        rect?.width &&
        rect?.height
    );

    window.__TAURI__.core.invoke('youtube_player_update', {
        videoId: playerState.currentVideoId || '',
        autoplay: nativeAutoplayPending && visible,
        start: Math.floor(playerState.currentTime || 0),
        left: rect?.left || 0,
        top: rect?.top || 0,
        width: rect?.width || 0,
        height: rect?.height || 0,
        visible,
        fullHeight: rect?.fullHeight || 0
    }).catch(() => {});
    if (visible) nativeAutoplayPending = false;
}

function animateNativeMacPlayerBounds() {
    const stopAt = performance.now() + 320;
    let lastUpdate = 0;
    const update = (time) => {
        if (time - lastUpdate >= 16 || time >= stopAt) {
            syncNativeMacPlayerBounds();
            lastUpdate = time;
        }
        if (time < stopAt) {
            requestAnimationFrame(update);
        }
    };
    requestAnimationFrame(update);
}

/**
 * Pause YouTube player if active
 */
export function pauseYouTube() {
    const iframe = document.getElementById('ytIframe');
    sendYouTubeMessage(iframe, { event: 'command', func: 'pauseVideo', args: [] });
    if (playerState.isPlaying) {
        playerState.isPlaying = false;
        nativeAutoplayPending = false;
        updatePlaybackControls();
    }
}

/**
 * Rewind YouTube to start (0s)
 */
export function rewindYouTubeToBeginning() {
    const iframe = document.getElementById('ytIframe');
    if (!iframe || !iframe.contentWindow) return;

    playerState.currentTime = 0;
    sendYouTubeMessage(iframe, { event: 'command', func: 'seekTo', args: [0, true] });
}

/**
 * Rewind YouTube by 10 seconds
 */
export function rewindYouTube10Seconds() {
    const iframe = document.getElementById('ytIframe');
    if (!iframe || !iframe.contentWindow) return;

    const targetTime = Math.max(0, (playerState.currentTime || 0) - 10);
    playerState.currentTime = targetTime;
    sendYouTubeMessage(iframe, { event: 'command', func: 'seekTo', args: [targetTime, true] });
}

/**
 * Toggle YouTube play / pause
 */
export function playPauseYouTube() {
    const iframe = document.getElementById('ytIframe');
    if (!iframe || !iframe.contentWindow) return false;

    // The saved video has not been loaded yet (first play after opening the song, or on a fresh install):
    // load it now, and show the panel until it plays, since YouTube only allows an embed that is visible
    if (iframe.dataset.loaded !== 'true' && !playerState.isPlaying && hasSavedVideo()) {
        loadCurrentTrack(true, { source: 'user' });
        updatePlaybackControls();
        return true;
    }

    if (playerState.isPlaying) {
        sendYouTubeMessage(iframe, { event: 'command', func: 'pauseVideo', args: [] });
        playerState.isPlaying = false;
        nativeAutoplayPending = false;
    } else {
        pauseSynthPlayer();
        clearSynthHighlights();
        showSheet(); // the video is on the screen before it plays
        sendYouTubeMessage(iframe, { event: 'command', func: 'playVideo', args: [] });
        playerState.isPlaying = true;
        playerState.hasStarted = true;
        setActiveAudioMode('youtube');
    }
    updatePlaybackControls();
    return true;
}

/**
 * Original is selected (for example when a song with a recording opens): its video is on the screen without waiting
 * for play. Only when a video is already known; the video already shown leaves it.
 */
export function showOriginalVideo() {
    if (isReaderLoading() || isVideoShown() || slotUsesOwnAudio() || !hasSavedVideo()) return;
    loadCurrentTrack(false);
    showSheet();
}

/**
 * Whether the video should be on the screen because of the selected sound (not because of playback). Opening a tab
 * changes the sound several times in a row (the reader, the player's reset, the synth's load), so the changes settle
 * first and the sheet follows the last one: it pops in once instead of in, out and in again.
 */
let settleTimer = 0;
export function scheduleOriginalVideo(want) {
    clearTimeout(settleTimer);
    if (want && isReaderLoading()) return; // the tab that is opening decides once it has loaded (see `majestictab:reader-loaded`)
    if (!want && isYouTubePlaying()) { closeSheet(); return; } // a playing video that is no longer the sound leaves at once
    settleTimer = setTimeout(() => (want ? showOriginalVideo() : closeSheet()), 250);
}

/** Whether a video is saved for the current song and track mode, even if its player has not been loaded yet. */
function hasSavedVideo() {
    try { return Boolean(getSongKey() && keyStorage.getItem(getStorageKey())); } catch { return false; }
}

export function isYouTubeAvailable() {
    return Boolean(playerState.currentVideoId || playerState.hasStarted || hasSavedVideo());
}

export function isYouTubePlaying() {
    return Boolean(playerState.isPlaying);
}

/**
 * Clean up a raw string (e.g. filename) to extract probable artist and song title
 */
export function parseSongInfo(filename = '', scoreTitle = '', scoreArtist = '') {
    let title = (scoreTitle || '').trim();
    let artist = (scoreArtist || '').trim();

    if (!title && filename) {
        // Strip extension (.gp, .gp5, .pdf, .txt, etc.)
        let cleanName = filename.replace(/\.(gp\d?|gpx|pdf|txt|cap)$/i, '').trim();
        // Replace underscores with spaces
        cleanName = cleanName.replace(/_/g, ' ');

        // Check for "Artist - Title" format
        if (cleanName.includes(' - ')) {
            const parts = cleanName.split(' - ');
            artist = parts[0].trim();
            title = parts.slice(1).join(' - ').trim();
        } else {
            title = cleanName;
        }
    }

    return { artist, title };
}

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
    const watchMatch = text.match(/(?:youtube(?:-nocookie)?\.com\/(?:watch\?.*v=|embed\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i);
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

/** Identity of the loaded song (artist and title, or the file name); also keys the song's audio sync data. */
export function getSongKey() {
    const pathKey = pathPlayerKey(playerState);   // folder library (a path song): the key that names the folder and the tab; null otherwise
    if (pathKey) return pathKey;
    // A library song that shares its artist and title with another has a key of its own
    const own = !playerState.packId && playerState.librarySongId ? ownSongKey(playerState.librarySongId) : null;
    if (own) return own;
    const base = [playerState.artist, playerState.title].filter(Boolean).join(' - ') || playerState.filename;
    // A pack opened from a file keeps its own audio and sync data, apart from a library song of the same name
    if (playerState.packId) return packSongKey(playerState.packId, base);
    // So does any other file opened directly: it reads nothing saved for another song of that artist and title
    if (!playerState.librarySongId && playerState.filename) return looseFileKey(playerState.filename, playerState.fileSize, base);
    return base;
}

/** Moves the active reader from an opened file's or .mpak's own key to a saved library song's key. */
export function promotePackToLibrary(song) {
    if (!song?.id) return;
    playerState.packId = null;
    playerState.librarySongId = song.id;
    playerState.artist = song.artist || '';
    if (song.title) playerState.title = song.title;
}

/**
 * Get default automated query string for the current song and mode
 */
export function getDefaultQuery(mode = playerState.trackMode) {
    const { artist, title } = playerState;
    const base = [artist, title].filter(Boolean).join(' ');

    if (!base) {
        return mode === 'backing' ? 'guitar backing track' : mode === 'solo' ? 'isolated guitar' : 'official audio';
    }

    if (mode === 'backing') {
        return `${base} guitar backing track`;
    } else if (mode === 'solo') {
        return `${base} isolated guitar`;
    } else {
        return `${base}`;
    }
}

/**
 * Build the query string for YouTube based on current song info, overrides, and mode
 */
export function buildQuery(mode = playerState.trackMode) {
    if (playerState.customQueries && playerState.customQueries[mode]) {
        return playerState.customQueries[mode];
    }
    if (playerState.customQuery) {
        return playerState.customQuery;
    }

    return getDefaultQuery(mode);
}

/**
 * True while the add-a-video field still holds the search the app wrote for the part that is open (nothing typed or pasted).
 * The Add to buttons then search for that part's own default (Backing's is "... guitar backing track") instead of reusing
 * another part's text.
 */
export function addVideoFieldUntouched() {
    return (document.getElementById('ytSearchQueryInput')?.value || '').trim() === buildQuery(playerState.trackMode);
}

/** Asks the add-a-video field to be added (the Add to buttons send it after switching the part). */
export const ADD_VIDEO_EVENT = 'majestictab:add-video-field';

/**
 * Synchronize the query input field and reset button with current query state
 */
export function updateQueryInputUI() {
    const input = document.getElementById('ytSearchQueryInput');
    const resetBtn = document.getElementById('ytResetQueryBtn');
    if (!input) return;

    const mode = playerState.trackMode;
    const currentQuery = buildQuery(mode);
    const defaultQuery = getDefaultQuery(mode);
    const isOverridden = Boolean(playerState.customQueries?.[mode] && playerState.customQueries[mode] !== defaultQuery);

    input.value = currentQuery;
    if (resetBtn) {
        resetBtn.style.display = isOverridden ? 'inline-flex' : 'none';
    }
}

/**
 * Switch between the original recording and the backing track: updates the search string
 * (adds "guitar backing track" for backing) and searches again unless a video is saved for that mode.
 * The recording panel's slot rows and the track radios both come through here.
 */
export function setYouTubeTrackMode(mode) {
    if (!isSlot(mode)) return;
    if (playerState.trackMode === mode) { applySyncedDefaults(); renderSyncedVideos(); return; }
    if (playerState.isSearching) {
        cancelYouTubeSearch();
    }
    playerState.trackMode = mode;
    setVideoId(null, 'user');
    updateQueryInputUI();
    loadCurrentTrack(true, { source: 'user' });
}

/**
 * Redo YouTube search with an optional query override
 */
export function redoSearchWithQuery(override = null) {
    const input = document.getElementById('ytSearchQueryInput');
    const mode = playerState.trackMode;
    const query = (override !== null ? override : (input?.value || '')).trim();
    const defaultQuery = getDefaultQuery(mode);

    if (playerState.isSearching) {
        cancelYouTubeSearch();
    }

    if (!playerState.customQueries) {
        playerState.customQueries = { original: '', backing: '', solo: '' };
    }

    if (!query || query === defaultQuery) {
        playerState.customQueries[mode] = '';
        playerState.customQuery = '';
    } else {
        playerState.customQueries[mode] = query;
        playerState.customQuery = query;
    }

    // Clear saved video ID so the search runs fresh
    keyStorage.removeItem(getStorageKey());
    useYouTubeSource();
    markUserPick(mode); // an explicit search wins over the synced default
    clearVideoRemoved(mode);
    setVideoId(null, 'user');

    updateQueryInputUI();
    loadCurrentTrack(true, { source: 'user', search: true });
}

/**
 * Public Invidious and Piped mirrors for client-side multi-mirror search
 */
const PUBLIC_MIRRORS = [
    { type: 'piped', url: 'https://pipedapi.ducks.party' },
    { type: 'piped', url: 'https://api.piped.private.coffee' }
];

/**
 * Search YouTube using Tauri native backend if available
 */
async function fetchYouTubeNativeSearch(query) {
    if (typeof window !== 'undefined' && window.__TAURI__?.core?.invoke) {
        try {
            const vid = await window.__TAURI__.core.invoke('youtube_search', { query });
            if (vid && /^[a-zA-Z0-9_-]{11}$/.test(vid)) {
                return vid;
            }
        } catch (e) {
            console.warn('[YouTube Native Search Error]', e);
        }
    }
    return null;
}

/**
 * Attempt to search public mirrors concurrently for a matching video ID
 */
async function fetchMultiMirrorSearch(query, parentSignal = null) {
    const fetchFromMirror = async (mirror) => {
        const timeoutController = new AbortController();
        const timeoutId = setTimeout(() => timeoutController.abort(), 3500);

        if (parentSignal) {
            parentSignal.addEventListener('abort', () => timeoutController.abort(), { once: true });
        }

        try {
            const endpoint = mirror.type === 'invidious'
                ? `${mirror.url}/api/v1/search?q=${encodeURIComponent(query)}&type=video`
                : `${mirror.url}/search?q=${encodeURIComponent(query)}&filter=videos`;

            const res = await fetch(endpoint, {
                signal: timeoutController.signal,
                headers: { 'Accept': 'application/json' }
            });
            clearTimeout(timeoutId);

            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();

            if (mirror.type === 'invidious' && Array.isArray(data) && data.length > 0) {
                const vid = data[0].videoId;
                if (vid && /^[a-zA-Z0-9_-]{11}$/.test(vid)) return vid;
            } else if (mirror.type === 'piped' && data?.items?.length > 0) {
                const vid = data.items[0].url?.replace('/watch?v=', '');
                if (vid && /^[a-zA-Z0-9_-]{11}$/.test(vid)) return vid;
            }
            throw new Error('No video found in response');
        } catch (e) {
            clearTimeout(timeoutId);
            throw e;
        }
    };

    try {
        return await Promise.any(PUBLIC_MIRRORS.map(m => fetchFromMirror(m)));
    } catch {
        return null;
    }
}

/**
 * Search YouTube Data API v3 if API key is configured in settings
 */
async function fetchYouTubeApiKeySearch(query, parentSignal = null) {
    const apiKey = localStorage.getItem('youtubeApiKey');
    if (!apiKey) return null;

    try {
        const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=1&q=${encodeURIComponent(query)}&key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(url, { signal: parentSignal });
        if (!res.ok) return null;
        const data = await res.json();
        if (data.items && data.items.length > 0) {
            return data.items[0].id?.videoId || null;
        }
    } catch (e) {
        if (e.name !== 'AbortError') {
            console.warn('[YouTube API Search Error]', e);
        }
    }
    return null;
}

/**
 * Cancel an ongoing automated search
 */
export function cancelYouTubeSearch() {
    if (activeSearchController) {
        activeSearchController.abort();
        activeSearchController = null;
    }
    playerState.isSearching = false;

    const iframe = document.getElementById('ytIframe');
    const prompt = document.getElementById('ytPlaceholderPrompt');
    const loadingIndicator = document.getElementById('ytLoadingIndicator');

    if (loadingIndicator) loadingIndicator.style.setProperty('display', 'none', 'important');
    if (iframe) {
        iframe.src = '';
        iframe.style.display = 'none';
        delete iframe.dataset.loaded;
    }
    if (prompt) {
        prompt.style.setProperty('display', 'flex', 'important');
    }
    updatePanelTitle();
}

const SEARCH_TIMEOUT_MS = 15000;

/**
 * Replace the spinner with an error and a "Try again" action after a search timeout
 */
/** Panel state for a recording slot with no video: no embed, no search running, the paste-a-link prompt. */
function showNoVideoPrompt() {
    const iframe = document.getElementById('ytIframe');
    const prompt = document.getElementById('ytPlaceholderPrompt');
    const loadingIndicator = document.getElementById('ytLoadingIndicator');
    const title = document.getElementById('ytPromptTitle');
    const retry = document.getElementById('ytRetrySearchBtn');
    if (iframe) {
        iframe.src = '';
        iframe.style.display = 'none';
        delete iframe.dataset.loaded;
    }
    if (loadingIndicator) loadingIndicator.style.setProperty('display', 'none', 'important');
    updatePanelTitle();
    if (title) title.textContent = 'No video attached.';
    if (retry) retry.hidden = true;
    if (prompt) prompt.style.setProperty('display', 'flex', 'important');
}

const removedKey = (mode = playerState.trackMode) => `yt_none_${encodeURIComponent(getSongKey().toLowerCase())}_${mode}`;
function clearVideoRemoved(mode = playerState.trackMode) {
    try { keyStorage.removeItem(removedKey(mode)); } catch { /* optional */ }
}

/** Detach the video from this song's recording slot and go back to having none (its sync points are kept). */
export function removeYouTubeVideo() {
    if (!getSongKey()) return;
    if (playerState.isSearching) cancelYouTubeSearch();
    pauseYouTube();
    try {
        keyStorage.removeItem(getStorageKey());
        keyStorage.setItem(removedKey(), '1');
    } catch { /* optional */ }
    markUserPick(); // do not fall back to a synced video by itself
    setVideoId(null, 'user');
    playerState.isPlaying = false;
    playerState.hasStarted = false;
    showNoVideoPrompt();
    updatePlaybackControls();
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
}

function showSearchTimeout() {
    const prompt = document.getElementById('ytPlaceholderPrompt');
    const loadingIndicator = document.getElementById('ytLoadingIndicator');
    const title = document.getElementById('ytPromptTitle');
    const retry = document.getElementById('ytRetrySearchBtn');
    if (loadingIndicator) loadingIndicator.style.setProperty('display', 'none', 'important');
    updatePanelTitle();
    if (title) title.textContent = 'The YouTube search timed out. Check your connection, then try again or paste a link under Add a video.';
    if (retry) retry.hidden = false;
    if (prompt) prompt.style.setProperty('display', 'flex', 'important');
}

/**
 * Update the YouTube iframe or prompt UI based on current video ID.
 * `videoId` forces a video without saving it for this song (Jam Mode).
 */
/**
 * Is the slot's recording a local file (or the file's own audio) rather than a video? Then the player leaves YouTube alone:
 * no search, no loading, no sheet, until the person adds or picks a video in the Original audio panel.
 */
function slotUsesOwnAudio(mode = playerState.trackMode) {
    const key = getSongKey();
    if (!key) return false;
    let source = null;
    try { source = keyStorage.getItem(slotSourceKey(key, mode)); } catch { /* optional */ }
    if (source === 'local' || source === 'embedded') return true;
    return source !== 'youtube' && songHasLocalSlot(key, mode);
}

/** A video is being added or picked: make YouTube the slot's sound (the video loads itself, so the source does not). */
function useYouTubeSource() {
    if (slotUsesOwnAudio()) window.dispatchEvent(new CustomEvent('majestictab:use-source', { detail: { source: 'youtube', load: false } }));
}

/** The person chose YouTube as the slot's source: show its saved video, or ask for a search or a link. Never searches. */
export function showYouTubeSource() {
    loadCurrentTrack(false);
}

async function loadCurrentTrack(autoplay = false, { videoId: forcedVideoId = null, source = 'auto', search = false } = {}) {
    const iframe = document.getElementById('ytIframe');
    const prompt = document.getElementById('ytPlaceholderPrompt');
    const loadingIndicator = document.getElementById('ytLoadingIndicator');
    const loadingQueryText = document.getElementById('ytLoadingQueryText');

    // A slot that plays a local file never touches YouTube on its own (Jam, a pasted link and an explicit search still do)
    if (source !== 'jam' && !forcedVideoId && !search && slotUsesOwnAudio()) {
        if (playerState.isSearching) cancelYouTubeSearch();
        if (loadingIndicator) loadingIndicator.style.setProperty('display', 'none', 'important');
        return;
    }

    // 1. Check if user already saved a video ID for this song & mode
    const storedId = keyStorage.getItem(getStorageKey());
    let videoId = forcedVideoId || storedId || playerState.currentVideoId;
    // A recording defaults to a video the song already has sync points for, before any search
    if (!videoId && !keyStorage.getItem(pickMarkerKey(playerState.trackMode))) {
        videoId = pickSyncedVideo(playerState.trackMode)?.videoId || null;
        if (videoId) keyStorage.setItem(getStorageKey(), videoId);
    }

    // A search runs only when the person asks for it (the search field or Search again): opening a song, switching between
    // Original and Backing or opening the panel never attaches a video by itself. The panel then asks for a search or a link.
    if (!videoId && !search) {
        showNoVideoPrompt();
        return;
    }

    // The video has to be on the screen while it plays, so playing opens the video sheet first (it also holds the
    // searching and not-found states of the player). Loading without playing leaves it closed.
    if (autoplay) showSheet();

    // 2. If no ID, attempt search with visible loading indicator and cancel capability
    if (!videoId) {
        if (activeSearchController) {
            activeSearchController.abort();
            activeSearchController = null;
        }

        const query = buildQuery();
        playerState.isSearching = true;

        if (iframe) {
            iframe.src = '';
            iframe.style.display = 'none';
            delete iframe.dataset.loaded;
        }
        if (prompt) prompt.style.setProperty('display', 'none', 'important');
        if (loadingIndicator) {
            loadingIndicator.style.setProperty('display', 'flex', 'important');
            if (loadingQueryText) {
                loadingQueryText.textContent = `"${query}"`;
            }
        }

        activeSearchController = new AbortController();
        const signal = activeSearchController.signal;

        let timedOut = false;
        let timer;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => { timedOut = true; resolve(null); }, SEARCH_TIMEOUT_MS);
        });
        const runSearch = async () => {
            // Check native search if on Tauri (desktop & mobile native)
            let found = await fetchYouTubeNativeSearch(query);

            // Check YouTube Data API if key provided
            if (!found && !signal.aborted && !timedOut) {
                found = await fetchYouTubeApiKeySearch(query, signal);
            }

            // If still no ID, attempt public mirrors search
            if (!found && !signal.aborted && !timedOut) {
                found = await fetchMultiMirrorSearch(query, signal);
            }
            return found;
        };

        try {
            // A search that never settles (stalled native call or network) must not spin forever
            videoId = await Promise.race([runSearch(), timeout]);
        } catch (e) {
            // Handled
        }
        clearTimeout(timer);

        if (timedOut && !videoId && !signal.aborted) {
            activeSearchController?.abort();
            activeSearchController = null;
            playerState.isSearching = false;
            showSearchTimeout();
            return;
        }

        if (signal.aborted) {
            return;
        }

        activeSearchController = null;
        playerState.isSearching = false;

        if (videoId) {
            keyStorage.setItem(getStorageKey(), videoId);
        }
    }

    setVideoId(videoId, source);
    updatePanelTitle();
    updateQueryInputUI();

    if (loadingIndicator) loadingIndicator.style.setProperty('display', 'none', 'important');

    if (videoId) {
        // We have a valid video ID -> show iframe
        if (prompt) prompt.style.setProperty('display', 'none', 'important');
        if (iframe) {
            iframe.style.display = 'block';
            const autoplayParam = autoplay ? '1' : '0';
            const relay = needsYouTubeRelay();
            const embedUrl = relay ? new URL(YOUTUBE_RELAY_URL) : new URL(`https://www.youtube-nocookie.com/embed/${videoId}`);
            if (relay) {
                embedUrl.searchParams.set('v', videoId);
            } else {
                embedUrl.searchParams.set('enablejsapi', '1');
                embedUrl.searchParams.set('playsinline', '1');
            }
            embedUrl.searchParams.set('autoplay', autoplayParam);

            const origin = (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') ? window.location.origin : '';
            const hostname = (typeof window !== 'undefined' && window.location?.hostname) ? window.location.hostname : '';
            const isLocalOrInternalHost = !hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]';
            const isValidHttpOrigin = origin && origin.startsWith('http') && !isLocalOrInternalHost && !origin.includes('tauri');
            if (isValidHttpOrigin && !relay) {
                embedUrl.searchParams.set('origin', origin);
                embedUrl.searchParams.set('widget_referrer', origin);
            }

            if (playerState.currentTime > 0) {
                embedUrl.searchParams.set('start', String(Math.floor(playerState.currentTime)));
            }
            if (autoplay) {
                pauseSynthPlayer();
                clearSynthHighlights();
                playerState.isPlaying = true;
                playerState.hasStarted = true;
                setActiveAudioMode('youtube');
                updatePlaybackControls();
            }
            const targetSrc = embedUrl.toString();
            if (isNativeOverlayPlayer()) {
                iframe.src = '';
                iframe.style.visibility = 'hidden';
            } else if (iframe.src !== targetSrc) {
                iframe.style.visibility = 'visible';
                iframe.src = targetSrc;
            } else if (autoplay && iframe.contentWindow) {
                iframe.style.visibility = 'visible';
                sendYouTubeMessage(iframe, { event: 'command', func: 'playVideo', args: [] });
            }
            iframe.dataset.loaded = 'true';
            syncNativeMacPlayerBounds(autoplay);
        }
    } else {
        // No video ID yet -> show search & prompt screen
        if (iframe) {
            iframe.src = '';
            iframe.style.display = 'none';
            iframe.style.visibility = 'visible';
            delete iframe.dataset.loaded;
        }
        syncNativeMacPlayerBounds();
        if (prompt) {
            prompt.style.setProperty('display', 'flex', 'important');
        }
    }
}

/**
 * Update titles, labels, and external links
 */
// Tabs of one library song can carry different score titles, so their sync points sit under different song keys.
// The keys seen for a library song are remembered, so a tab can offer the synced videos of its sibling tabs.
const songKeysStore = (id) => `yt_song_keys_${id}`;
export function rememberSongKey(librarySongId, key, meta = {}) {
    if (!librarySongId || !key) return;
    if (pathLibrary(librarySongId)) return;   // folder library: a path song's tabs are in the merged view, nothing is remembered per key
    try {
        const raw = JSON.parse(localStorage.getItem(songKeysStore(librarySongId)) || '[]');
        const list = raw.map(item => (typeof item === 'string' ? { key: item } : item));
        const entry = {
            key,
            filename: meta.filename || playerState.filename || '',
            tabName: meta.tabName || playerState.tabName || '',
            sourceWebsite: meta.sourceWebsite || playerState.sourceWebsite || null,
            sourceUrl: meta.sourceUrl || playerState.sourceUrl || null
        };
        const existingIdx = list.findIndex(e => e.key && e.key.toLowerCase() === key.toLowerCase());
        if (existingIdx >= 0) {
            list[existingIdx] = { ...list[existingIdx], ...entry };
        } else {
            list.push(entry);
        }
        localStorage.setItem(songKeysStore(librarySongId), JSON.stringify(list.slice(-20)));
    } catch { /* optional */ }
}

// The name of each library song's default tab, learned from the library when a tab opens (the sibling order is read
// synchronously, so it uses what is known; without it the remembered-key order stands).
const defaultTabNames = new Map();

/** Entries with the one whose tab name is `defaultTabName` first; the rest keep their order. */
export function defaultTabFirst(entries, defaultTabName) {
    const want = String(defaultTabName || '').toLowerCase();
    if (!want) return entries;
    const isDefault = (e) => String(e.tabName || '').toLowerCase() === want;
    return [...entries.filter(isDefault), ...entries.filter((e) => !isDefault(e))];
}

function siblingSongKeys() {
    const own = getSongKey() || '';
    if (!playerState.librarySongId) return [];
    if (pathPlayerKey(playerState)) return [];   // folder library: other tabs read through syncFor in the merged view, no remembered keys
    try {
        const raw = JSON.parse(localStorage.getItem(songKeysStore(playerState.librarySongId)) || '[]');
        return defaultTabFirst(raw
            .map(item => (typeof item === 'string' ? { key: item } : item))
            .filter(e => e.key && e.key.toLowerCase() !== own.toLowerCase()), defaultTabNames.get(playerState.librarySongId));
    } catch { return []; }
}

function learnDefaultTabName(songId) {
    if (!songId) return;
    import('./libraryStore.js').then((m) => m.getSongById(songId)).then((song) => {
        const tabs = Array.isArray(song?.tabOptions) ? song.tabOptions : [];
        const name = (tabs.find((t) => t.id === song?.defaultTabId) || tabs[0])?.name || '';
        if (name === (defaultTabNames.get(songId) || '')) return;
        defaultTabNames.set(songId, name);
        if (playerState.librarySongId === songId) window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    }).catch(() => {});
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

    // Also look up tabs from libraryStore
    try {
        const { getSongById } = await import('./libraryStore.js');
        const song = await getSongById(playerState.librarySongId);
        if (song && Array.isArray(song.tabOptions)) {
            song.tabOptions.forEach(tab => {
                const tabKey = tab.name || '';
                if (tabKey && tabKey.toLowerCase() !== (playerState.tabName || '').toLowerCase() && tabKey.toLowerCase() !== own.toLowerCase()) {
                    siblingEntries.push({
                        key: tabKey,
                        tabName: tab.name,
                        sourceWebsite: tab.sourceWebsite || null,
                        sourceUrl: tab.sourceUrl || null
                    });
                }
            });
        }
    } catch { /* optional */ }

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
    const media = {
        ...siblingVideo.media,
        origin
    };
    const record = saveRecord(getSongKey(), media, siblingVideo.points);
    if (record) {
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
            window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
            bindSyncedVideo(siblingVideo.videoId);
        }
        return true;
    }
    return false;
}

/**
 * Delete synced videos & associated sync points from this tab, supporting multi-select deletion.
 */
export function deleteSyncedVideos(videoIds) {
    if (!Array.isArray(videoIds) || !videoIds.length || !getSongKey()) return 0;
    const records = listOwnRecords(getSongKey());
    let deletedCount = 0;
    let deletedActive = false;

    for (const r of records) {
        if (r.media?.kind === 'youtube' && videoIds.includes(r.media.videoId)) {
            deleteRecord(getSongKey(), r.media);
            deletedCount++;
            if (playerState.currentVideoId === r.media.videoId) {
                deletedActive = true;
            }
            for (const mode of SLOTS) {
                if (keyStorage.getItem(getStorageKey(mode)) === r.media.videoId) {
                    keyStorage.removeItem(getStorageKey(mode));
                }
            }
        }
    }

    if (deletedCount > 0) {
        if (deletedActive) {
            playerState.currentVideoId = null;
            applySyncedDefaults({ reload: true });
        }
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
 * When a song gets sync points (a tab download), a video found by search is replaced by the matching synced
 * one. A video the user chose is kept.
 */
export function applySyncedDefaults({ reload = true } = {}) {
    if (!getSongKey()) return;
    const synced = new Set(getSyncedVideos().map(v => v.videoId));
    let changedCurrent = false;
    for (const mode of SLOTS) {
        const pick = pickSyncedVideo(mode);
        if (!pick) continue;
        const saved = keyStorage.getItem(getStorageKey(mode));
        const userPicked = !!keyStorage.getItem(pickMarkerKey(mode));
        if (saved && (synced.has(saved) || userPicked)) {
            // Another listener may have stored the synced pick already (reload: false) while the panel is still
            // searching or showing something else, so the pick still has to reach the screen.
            const pending = !userPicked && saved === pick.videoId && mode === playerState.trackMode
                && (playerState.isSearching || playerState.currentVideoId !== pick.videoId);
            if (!pending) continue;
        } else {
            keyStorage.setItem(getStorageKey(mode), pick.videoId);
        }
        if (mode === playerState.trackMode) changedCurrent = true;
    }
    if (changedCurrent && reload && playerState.isOpen && !playerState.isPlaying) {
        // A search for this song is still running: drop it, the synced video replaces its result
        if (playerState.isSearching) cancelYouTubeSearch();
        if (playerState.currentVideoId !== keyStorage.getItem(getStorageKey())) setVideoId(null, 'auto');
        loadCurrentTrack(false);
    }
}

// --- The videos remembered for this recording -------------------------------------------------------------------

let lastRememberedId = null;
export const VIDEO_LIST_CHANGED_EVENT = 'majestictab:video-list-changed';
let armedRemoval = null;
let armTimer = 0;

/** Remembers the video that is loaded as a choice for the current slot (not a Jam video, which belongs to the host). */
function rememberCurrentVideo() {
    const id = playerState.currentVideoId;
    const songKey = getSongKey();
    if (!id || !songKey || playerState.videoSource === 'jam') return;
    if (lastRememberedId === `${songKey}|${playerState.trackMode}|${id}`) return;
    lastRememberedId = `${songKey}|${playerState.trackMode}|${id}`;
    const synced = new Set(getSyncedVideos().map((v) => v.videoId));
    // Added by the person (a link or a search): say so, since the list below is where it now is
    const isNew = playerState.videoSource === 'user' && !getVideoChoices().some((c) => c.videoId === id && c.lastUsedAt > 1);
    rememberVideo(songKey, playerState.trackMode, id, (vid) => synced.has(vid));
    if (isNew) showToast('Added to the list of videos');
    if (document.getElementById('ytVideoSection') && !document.getElementById('ytVideoSection').hidden) renderSyncedVideos();
}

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

const videoTitle = (id) => getVideoInfo(id)?.title || 'Loading…';
const videoSubline = (id, count, meta) => [roleLabel(meta), 'YouTube', getVideoInfo(id)?.author, tracksNote(meta), count ? `Mapped · ${count} ${count === 1 ? 'point' : 'points'}` : 'Not mapped'].filter(Boolean).join(' · ');

function disarm() { clearTimeout(armTimer); armedRemoval = null; }
function arm(kind, id) {
    disarm();
    if (kind === 'remove') armedRemoval = id; // `part|video`
    armTimer = setTimeout(() => { disarm(); renderSyncedVideos(); }, 4000);
}

function videoRow({ videoId, count, meta, nested }, current, { remove = false, active = true, slot = playerState.trackMode } = {}) {
    const row = document.createElement('div');
    row.className = nested ? 'vrow vrow-nested' : 'vrow';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', active && videoId === current ? 'true' : 'false');
    btn.dataset.videoId = videoId;
    const rd = document.createElement('span'); rd.className = 'rd'; rd.setAttribute('aria-hidden', 'true');
    const t = document.createElement('span'); t.className = 't';
    const b = document.createElement('b'); b.textContent = meta?.label || videoTitle(videoId);
    const sub = document.createElement('span'); sub.textContent = videoSubline(videoId, count, meta);
    t.append(b, sub);
    btn.append(rd, t);
    row.append(btn);
    if (remove) {
        for (const to of otherSlots(slot)) {
            const mv = document.createElement('button');
            mv.type = 'button';
            mv.className = 'btn rec-text-btn vrow-move';
            mv.dataset.moveVideoId = videoId;
            mv.dataset.moveVideoSlot = slot;
            mv.dataset.moveVideoTo = to;
            mv.textContent = `Move to ${SLOT_NAME[to]}`;
            row.append(mv);
        }
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'btn rec-text-btn vrow-remove';
        rm.dataset.removeVideoId = videoId;
        rm.dataset.removeVideoSlot = slot; // a listing is a video in one part: the same video in the other part is its own listing
        const armed = armedRemoval === `${slot}|${videoId}`;
        rm.textContent = armed ? `Delete ${count} map points too?` : 'Remove';
        if (armed) rm.classList.add('is-armed');
        row.append(rm);
    }
    return row;
}

/** The list of remembered videos in the Original panel (and the copy picker). Not async work for the caller to wait on. */
export async function renderSyncedVideos() {
    const wrap = document.getElementById('ytVideoSection');
    const list = document.getElementById('ytVideoList');
    if (!wrap || !list) return;

    const choices = getVideoChoices();
    wrap.hidden = choices.length === 0;
    setRecordingsPresent('videos', choices.length > 0);
    const removeMode = isRemoveMode();
    // The Sound panel lists both parts' videos from its own rows: tell it, since this list may be empty (hidden) and then changes nothing it watches
    const done = () => window.dispatchEvent(new CustomEvent(VIDEO_LIST_CHANGED_EVENT));
    if (wrap.hidden) { list.textContent = ''; done(); return; }

    const current = keyStorage.getItem(getStorageKey()) || playerState.currentVideoId;
    const active = !slotUsesOwnAudio();
    list.textContent = '';
    choices.forEach((c) => {
        list.appendChild(videoRow(c, current, { remove: removeMode, active }));
        if (!getVideoInfo(c.videoId)) lookupVideoInfo(c.videoId);
    });
    done();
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
async function removeVideoChoice(videoId, slot = playerState.trackMode) {
    const songKey = getSongKey();
    if (!songKey || !videoId) return;
    const wasCurrent = slot === playerState.trackMode && (playerState.currentVideoId === videoId || keyStorage.getItem(getStorageKey(slot)) === videoId);
    if (pathVideos(songKey)) {   // folder library: the song itself is written first, then the list and the player follow it
        disarm();
        const out = await pathRemoveVideo(songKey, videoId, slot);
        if (!out.ok) { if (out.reason === 'in-pack') showToast('This video is part of a music pack and cannot be removed', 'error'); renderSyncedVideos(); return; }
        if (getSongKey() !== songKey) return;
        forgetVideo(songKey, slot, videoId);
        if (!SLOTS.some((other) => getVideoChoices(other).some((c) => c.videoId === videoId))) forgetRecordingMeta(songKey, { kind: 'youtube', videoId });
        afterListingGone(videoId, slot, wasCurrent);
        return;
    }
    forgetVideo(songKey, slot, videoId);
    if (keyStorage.getItem(getStorageKey(slot)) === videoId) keyStorage.removeItem(getStorageKey(slot));
    const shownWithPoints = getVideoChoices(slot).find((c) => c.videoId === videoId)?.count > 0;
    if (shownWithPoints) deleteRecord(songKey, { kind: 'youtube', videoId });
    if (!SLOTS.some((other) => listedIn(songKey, other, videoId))) forgetRecordingMeta(songKey, { kind: 'youtube', videoId });
    afterListingGone(videoId, slot, wasCurrent);
}

/** A part lost a video: tell the views, and if it was playing there the next one takes over. */
function afterListingGone(videoId, slot, wasCurrent) {
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    disarm();
    if (wasCurrent) {
        const next = getVideoChoices(slot).find((c) => c.videoId !== videoId);
        if (next) bindSyncedVideo(next.videoId); else removeYouTubeVideo();
    }
    renderSyncedVideos();
}

/**
 * Moves a video to another part. Its map points belong to the video and go with it. A pack's
 * description of it (role) follows the part, so the list does not put it back.
 */
async function moveVideoChoice(videoId, from, to) {
    const songKey = getSongKey();
    if (!songKey || !videoId || !isSlot(to) || to === from) return;
    const wasCurrent = from === playerState.trackMode && (playerState.currentVideoId === videoId || keyStorage.getItem(getStorageKey(from)) === videoId);
    if (pathVideos(songKey)?.some((v) => v.videoId === videoId)) {
        disarm();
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
    afterListingGone(videoId, from, wasCurrent);
}

/**
 * A press inside a list of remembered videos: Remove (a video with sync points takes a second press) or pick the video.
 * `beforePick` runs first, so a list that belongs to the other slot can make that slot the active one.
 */
export function handleVideoListClick(e, beforePick = null) {
    const mv = e.target.closest('[data-move-video-id]');
    if (mv) {
        e.stopPropagation();
        moveVideoChoice(mv.dataset.moveVideoId, mv.dataset.moveVideoSlot || playerState.trackMode, mv.dataset.moveVideoTo);
        return;
    }
    const rm = e.target.closest('[data-remove-video-id]');
    if (rm) {
        e.stopPropagation();
        const id = rm.dataset.removeVideoId;
        const slot = rm.dataset.removeVideoSlot || playerState.trackMode;
        const count = getVideoChoices(slot).find((c) => c.videoId === id)?.count || 0;
        // A video with sync points takes a second press: it would delete them
        if (count > 0 && !pathVideoSharesRecording(getSongKey(), id) && armedRemoval !== `${slot}|${id}`) { arm('remove', `${slot}|${id}`); renderSyncedVideos(); return; }
        removeVideoChoice(id, slot);
        return;
    }
    const row = e.target.closest('[data-video-id]');
    if (row && !isRemoveMode()) { beforePick?.(); bindSyncedVideo(row.dataset.videoId); }
}

/** The rows for one slot's remembered videos, whichever slot is active; the Sound panel lists every slot at once. */
export function buildVideoRows(slot) {
    const choices = getVideoChoices(slot);
    const current = keyStorage.getItem(getStorageKey(slot)) || (slot === playerState.trackMode ? playerState.currentVideoId : null);
    const active = !slotUsesOwnAudio(slot);
    // A video a pack gave a role belongs to the part that role is for, even when it was also played in the other slot
    const belongs = (c) => !c.meta?.role || partOfRole(c.meta.role) === slot || c.videoId === current;
    return choices.filter(belongs).map((c) => {
        if (!getVideoInfo(c.videoId)) lookupVideoInfo(c.videoId);
        return videoRow(c, current, { remove: isRemoveMode(), active, slot });
    });
}

function initVideoList() {
    document.getElementById('ytVideoList')?.addEventListener('click', (e) => handleVideoListClick(e));
    window.addEventListener(REC_REMOVE_MODE_EVENT, () => { disarm(); renderSyncedVideos(); });
    window.addEventListener(SYNC_CHANGED_EVENT, () => renderSyncedVideos());
}

export function bindSyncedVideo(videoId) {
    if (!videoId) return;
    if (playerState.isSearching) cancelYouTubeSearch();
    useYouTubeSource();
    keyStorage.setItem(getStorageKey(), videoId);
    clearVideoRemoved();
    markUserPick();
    loadCurrentTrack(playerState.isPlaying || playerState.hasStarted, { videoId, source: 'user' });
    renderSyncedVideos();
    emitYouTubeEvent('info', { videoId });
}

function updatePanelTitle() {
    renderSyncedVideos();
    const titleEl = document.getElementById('ytPanelTitle');
    const promptTitle = document.getElementById('ytPromptTitle');
    const searchExternalBtn = document.getElementById('ytSearchExternalBtn');
    const externalLink = document.getElementById('ytExternalLink');

    const songLabel = [playerState.artist, playerState.title].filter(Boolean).join(' - ') + ' song';
    const modeLabel = { original: 'Original', backing: 'Backing Track', solo: 'Solo' }[playerState.trackMode];
    const sheetName = document.getElementById('ytSheetName');
    if (sheetName) sheetName.textContent = `${{ original: 'Original recording', backing: 'Backing track', solo: 'Solo' }[playerState.trackMode]} · ${plainSongKey(getSongKey()) || 'No song'}`;
    const query = buildQuery();
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;

    if (titleEl) {
        titleEl.textContent = `${songLabel} (${modeLabel})`;
    }

    if (promptTitle) {
        promptTitle.textContent = `${songLabel} (${modeLabel})`;
    }

    if (searchExternalBtn) {
        searchExternalBtn.href = searchUrl;
    }

    if (externalLink) {
        if (playerState.currentVideoId) {
            externalLink.href = `https://www.youtube.com/watch?v=${playerState.currentVideoId}`;
        } else {
            externalLink.href = searchUrl;
        }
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
        // Ensure Synth / SoundFont panel and Score Options panel are closed and synth playback paused when opening YouTube panel
        toggleSynthPanel(false);
        toggleScoreOptionsPanel(false);
        document.getElementById('pdfBookmarksPanelCloseBtn')?.click();
        pauseSynthPlayer();
        clearSynthHighlights();
        // The panel draws over the video sheet and both stay, on every platform
        updateYouTubePanelPosition();
        showPanel(panel, 'block');
        if (chevron) {
            chevron.className = 'bi-chevron-up ms-1';
        }
        toggleBtn?.classList.add('active');
        mobileBtn?.classList.add('active');
        updateQueryInputUI();

        // Load the saved or searched video in the background so the panel can say what it found (the source line
        // and its sync state). It is not shown and does not play: the video sheet opens when playback starts.
        const iframe = document.getElementById('ytIframe');
        if (!iframe?.dataset.loaded && !playerState.currentVideoId && !playerState.isSearching) {
            loadCurrentTrack(false);
        }
    } else {
        hidePanel(panel);
        panel.classList.remove('popup-from-bottom');
        if (chevron) {
            chevron.className = 'bi-chevron-down ms-1';
        }
        toggleBtn?.classList.remove('active');
        mobileBtn?.classList.remove('active');
    }
    syncNativeMacPlayerBounds();
}

/**
 * Update visibility and state of playback buttons in top bar
 */
function updatePlaybackControls() {
    updateGlobalRewindButton();
}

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
    tabId = null
} = {}) {
    if (activeSearchController) {
        activeSearchController.abort();
        activeSearchController = null;
    }
    const { artist, title } = parseSongInfo(filename, scoreTitle, scoreArtist);

    playerState.artist = artist;
    playerState.title = title;
    playerState.filename = filename;
    playerState.fileSize = fileSize;
    playerState.librarySongId = librarySongId || null;
    setActiveLibraryId(librarySongId);
    playerState.tabId = tabId || null;
    playerState.packId = packId || null;
    playerState.tabName = tabName || filename || '';
    playerState.sourceWebsite = sourceWebsite || null;
    playerState.sourceUrl = sourceUrl || null;
    rememberSongKey(playerState.librarySongId, getSongKey(), {
        filename: playerState.filename,
        tabName: playerState.tabName,
        sourceWebsite: playerState.sourceWebsite,
        sourceUrl: playerState.sourceUrl
    });
    // Audio the bulk import attached to this library song is linked to the key the reader uses for it
    const adoptId = playerState.librarySongId;
    const adoptKey = getSongKey();
    if (!pathLibrary(adoptId)) import('./audioSync/libraryAudio.js').then((m) => m.adoptLibraryAudio(adoptId, adoptKey)).catch(() => {});   // a path song has no bulk-imported audio to adopt
    learnDefaultTabName(adoptId);
    playerState.customQueries = { original: '', backing: '', solo: '' };
    playerState.customQuery = '';
    setVideoId(null, 'song');
    playerState.currentTime = 0;
    playerState.isPlaying = false;
    playerState.hasStarted = false;
    playerState.isSearching = false;

    // A new song closes the video sheet and ensures the sound menu is closed
    closeSheet();
    resetPeek();
    toggleYouTubePanel(false);

    // Show YouTube toggle button in audio source pill
    const ytBtn = document.getElementById('ytToggleBtn');
    if (ytBtn) {
        ytBtn.style.display = 'inline-flex';
    }

    // Synced videos become the saved video of their part (no search)
    applySyncedDefaults({ reload: false });

    // The part last used for this song, else the default one, among those with something to play
    playerState.trackMode = preferredSlot(getSongKey());

    // A song with sync points or a local audio file opens on its recording; otherwise the synth is selected
    setActiveAudioMode(songHasSyncPoints(getSongKey()) || songHasLocalAudio(getSongKey()) ? 'real' : 'synth');

    updatePlaybackControls();

    // Default to Original Song radio (checked)
    const slotRadio = document.getElementById({ original: 'ytTrackOriginal', backing: 'ytTrackBacking', solo: 'ytTrackSolo' }[playerState.trackMode]);
    if (slotRadio) {
        slotRadio.checked = true;
    }

    // Reset iframe dataset.loaded and loading indicator
    const iframe = document.getElementById('ytIframe');
    if (iframe) {
        iframe.src = '';
        iframe.style.display = 'none';
        iframe.style.visibility = 'visible';
        delete iframe.dataset.loaded;
    }
    syncNativeMacPlayerBounds();
    const loadingIndicator = document.getElementById('ytLoadingIndicator');
    if (loadingIndicator) {
        loadingIndicator.style.setProperty('display', 'none', 'important');
    }

    updatePanelTitle();
    updateQueryInputUI();

    // If panel is already open, reload with new song
    if (playerState.isOpen) {
        loadCurrentTrack(false);
    }
}

/**
 * Initialize YouTube Player controls and event listeners
 */
export function initYouTubePlayer() {
    const toggleBtn = document.getElementById('ytToggleBtn');
    const closeBtn = document.getElementById('ytPanelCloseBtn');
    const cancelSearchBtn = document.getElementById('ytCancelSearchBtn');
    const originalRadio = document.getElementById('ytTrackOriginal');
    const backingRadio = document.getElementById('ytTrackBacking');
    const ytApiKeyInput = document.getElementById('ytApiKeyInput');

    // Load saved API Key if any
    if (ytApiKeyInput) {
        ytApiKeyInput.value = localStorage.getItem('youtubeApiKey') || '';
        ytApiKeyInput.addEventListener('change', () => {
            const key = ytApiKeyInput.value.trim();
            if (key) {
                localStorage.setItem('youtubeApiKey', key);
            } else {
                localStorage.removeItem('youtubeApiKey');
            }
        });
    }

    // Toggle button in top bar
    toggleBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        pauseSynthPlayer();
        clearSynthHighlights();
        toggleYouTubePanel();
    });

    window.addEventListener('resize', () => {
        if (playerState.isOpen) updateYouTubePanelPosition();
        syncNativeMacPlayerBounds();
    });

    // The video sheet: closing it pauses (a player that is not shown must not play), and the native player follows it.
    initYtSheet({
        onClose: () => { clearTimeout(settleTimer); settleTimer = 0; sheetClosedAt = performance.now(); pauseYouTube(); },
        // Back in the reader with Original (YouTube) selected: its video is on the screen again
        onReaderShown: () => {
            if (isReaderLoading()) return;
            const original = document.getElementById('mobileYtToggleBtn')?.classList.contains('active-audio-mode');
            const youtube = !slotUsesOwnAudio();
            if (original && youtube) scheduleOriginalVideo(true);
        }
    });
    // The tab has finished loading: its Original video (if that is the sound) comes up now, never the previous tab's before
    window.addEventListener('majestictab:reader-loaded', () => {
        if (document.body.classList.contains('library-view-active')) return;
        const original = document.getElementById('mobileYtToggleBtn')?.classList.contains('active-audio-mode');
        if (original && !slotUsesOwnAudio()) scheduleOriginalVideo(true);
    });
    onSheetChange(() => { if (isNativeOverlayPlayer()) animateNativeMacPlayerBounds(); else syncNativeMacPlayerBounds(); });
    // The fretboard (and the panels' space) moving the sheet: the native player, which draws above the page, moves with it
    if (isNativeOverlayPlayer()) {
        new MutationObserver(() => { if (isVideoShown()) animateNativeMacPlayerBounds(); })
            .observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
    // A tap on the grabber, or the sheet fading in or out: the native player follows from the first frame of the CSS transition
    onSheetTransition(() => { if (isNativeOverlayPlayer()) animateNativeMacPlayerBounds(); });
    // While the sheet is dragged the native player follows every frame, not just when the drag ends
    let moveQueued = false;
    onSheetMove(() => {
        if (!isNativeOverlayPlayer() || moveQueued) return;
        moveQueued = true;
        requestAnimationFrame(() => { moveQueued = false; syncNativeMacPlayerBounds(); });
    });

    // Close button in panel
    closeBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleYouTubePanel(false);
    });

    document.getElementById('ytRetrySearchBtn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        e.currentTarget.hidden = true;
        loadCurrentTrack(false, { search: true });
    });

    // Cancel search button in loading state
    cancelSearchBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        cancelYouTubeSearch();
    });

    initVideoList();

    // Initialize synced videos management and copy modals
    import('./audioSync/syncedVideosModal.js').then(({ initSyncedVideosModals }) => {
        initSyncedVideosModals();
    }).catch(() => {});

    // Track Mode Selector (Original vs Backing)
    originalRadio?.addEventListener('change', () => {
        if (originalRadio.checked) setYouTubeTrackMode('original');
    });

    backingRadio?.addEventListener('change', () => {
        if (backingRadio.checked) setYouTubeTrackMode('backing');
    });

    document.getElementById('ytTrackSolo')?.addEventListener('change', (e) => {
        if (e.target.checked) setYouTubeTrackMode('solo');
    });

    // Query Override and Redo Search controls
    const queryInput = document.getElementById('ytSearchQueryInput');
    const resetQueryBtn = document.getElementById('ytResetQueryBtn');

    resetQueryBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        redoSearchWithQuery(getDefaultQuery(playerState.trackMode));
    });

    // One field for adding a video: a YouTube link or video ID is added as it is, anything else is a search whose first
    // match is added. Either way the video goes onto the list of videos for this recording.
    const handleInput = (typed = null, useDefault = false) => {
        // Switching the part resets the field to that part's search, so the buttons pass on what was typed before they switched
        const text = (typeof typed === 'string' ? typed : (queryInput?.value || '')).trim();
        if (!text) return;

        if (playerState.isSearching) {
            cancelYouTubeSearch();
        }

        // Nothing was typed: search for the part's own default (the part is already switched to)
        if (useDefault) {
            redoSearchWithQuery(getDefaultQuery(playerState.trackMode));
            return;
        }

        const videoId = extractVideoId(text);
        if (videoId) {
            useYouTubeSource();
            setVideoId(videoId, 'user');
            keyStorage.setItem(getStorageKey(), videoId);
            clearVideoRemoved();
            markUserPick();
            loadCurrentTrack(true, { source: 'user' });
            updateQueryInputUI(); // the field goes back to the search text; the video is on the list
            emitYouTubeEvent('info', { videoId }); // the Original recording row names the new video
        } else {
            redoSearchWithQuery(text);
        }
    };

    // The part the video goes to is chosen with the Add to buttons: nothing is added by Enter or a
    // paste. The buttons switch the part first (slotRecordings.js), then ask for the field to be added.
    window.addEventListener(ADD_VIDEO_EVENT, (e) => handleInput(e.detail?.text, Boolean(e.detail?.useDefault)));

    // Listen for YouTube iframe postMessage events (currentTime and player state)
    window.addEventListener('message', (event) => {
        try {
            let data = event.data;
            if (typeof data === 'string') {
                data = JSON.parse(data);
            }
            if (!data || typeof data !== 'object') return;

            let stateChanged = false;
            let timeChanged = false;

            // The first message after the handshake (initialDelivery) carries the video's title and channel
            if (data.event === 'initialDelivery' && data.info) captureVideoData(data.info);

            // YouTube iframe API sends infoDelivery messages with currentTime & playerState
            if (data.event === 'infoDelivery' && data.info) {
                captureVideoData(data.info);
                // The player resets to full volume on each load; push the master level when it differs
                if (typeof data.info.volume === 'number' && Math.abs(data.info.volume - getMasterVolume() * 100) > 1) applyYouTubeVolume();
                if (typeof data.info.duration === 'number' && data.info.duration > 0) playerState.duration = data.info.duration;
                if (typeof data.info.currentTime === 'number') {
                    playerState.currentTime = data.info.currentTime;
                    // currentTimeLastUpdated_ is the wall clock (s) at which currentTime was sampled.
                    const sampledAgoMs = Date.now() - Number(data.info.currentTimeLastUpdated_) * 1000;
                    timeReportedAt = performance.now() - (sampledAgoMs >= 0 && sampledAgoMs < 5000 ? sampledAgoMs : 0);
                    timeChanged = true;
                }
                if (typeof data.info.playbackRate === 'number' && data.info.playbackRate !== playerState.playbackRate) {
                    playerState.playbackRate = data.info.playbackRate;
                    emitYouTubeEvent('rate', { rate: data.info.playbackRate });
                }
                if (typeof data.info.playerState === 'number') {
                    reportYouTubeState(data.info.playerState);
                    const playing = (data.info.playerState === 1);
                    if (playing) {
                        playerState.hasStarted = true;
                        pauseSynthPlayer();
                        clearSynthHighlights();
                        setActiveAudioMode('youtube');
                    }
                    if (playerState.isPlaying !== playing) {
                        playerState.isPlaying = playing;
                        stateChanged = true;
                    }
                }
            } else if (data.event === 'onStateChange' && typeof data.info === 'number') {
                reportYouTubeState(data.info);
                const playing = (data.info === 1);
                if (playing) {
                    playerState.hasStarted = true;
                    pauseSynthPlayer();
                    clearSynthHighlights();
                    setActiveAudioMode('youtube');
                }
                if (playerState.isPlaying !== playing) {
                    playerState.isPlaying = playing;
                    stateChanged = true;
                }
            }

            if (stateChanged) {
                updatePlaybackControls();
            }
            if (timeChanged) {
                emitYouTubeEvent('time', { timeSec: playerState.currentTime, playing: reportedPlaying });
            }
        } catch (e) {
            // Ignore non-JSON messages from other sources
        }
    });

    if (isNativeOverlayPlayer()) {
        window.__TAURI__.event.listen('youtube-player-state', ({ payload }) => {
            window.dispatchEvent(new MessageEvent('message', { data: payload }));
        });
    }

    if (window.__TAURI__) {
        window.__TAURI__.event.listen('youtube-auth-completed', () => {
            const iframe = document.getElementById('ytIframe');
            if (iframe && iframe.src) {
                iframe.src = iframe.src;
            }
            if (playerState.currentVideoId) {
                loadCurrentTrack(playerState.isPlaying || playerState.hasStarted);
            }
        });
    }

    const iframe = document.getElementById('ytIframe');
    if (iframe) {
        iframe.addEventListener('load', () => {
            if (isNativeOverlayPlayer()) return;
            try {
                sendYouTubeMessage(iframe, { event: 'listening', id: 1 });
                sendYouTubeMessage(iframe, {
                    event: 'command',
                    func: 'addEventListener',
                    args: ['onStateChange']
                });
                if (playerState.isPlaying || playerState.hasStarted) {
                    sendYouTubeMessage(iframe, { event: 'command', func: 'playVideo', args: [] });
                }
            } catch (e) {
                // Ignore cross-origin error if any
            }
        });
    }

    // Guard: a playing video is always on the screen, at least 200 x 200, and not covered. Anything that left it
    // hidden (a bug, a path that did not open the sheet) is put right here instead of playing out of sight.
    setInterval(() => {
        if (!(reportedPlaying || playerState.isPlaying)) return;
        if (performance.now() - sheetClosedAt < 2500) return;
        if (!isVideoShown()) { showSheet(); return; }
        const wrap = document.getElementById('ytPlayerWrapper');
        const r = wrap?.getBoundingClientRect();
        if (r && (r.width < 200 || r.height < 200)) console.warn('[YouTube] the player is smaller than 200 x 200:', Math.round(r.width), 'x', Math.round(r.height));
        if (r && r.width && r.height) {
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (top && !wrap.contains(top) && !top.closest('.rpanel')) console.warn('[YouTube] something covers the player:', top.id || top.className);
        }
    }, 1000);

    // Periodically send listening event to iframe to ensure continuous time & state updates
    setInterval(() => {
        if (playerState.isOpen || playerState.hasStarted) {
            const currentIframe = document.getElementById('ytIframe');
            if (currentIframe && currentIframe.contentWindow) {
                try {
                    sendYouTubeMessage(currentIframe, { event: 'listening', id: 1 });
                } catch (e) {
                    // Ignore cross-origin error if any
                }
            }
        }
    }, 1000);

    if (isNativeOverlayPlayer()) {
        const syncBounds = () => syncNativeMacPlayerBounds();
        if (typeof ResizeObserver !== 'undefined' && iframe) {
            new ResizeObserver(syncBounds).observe(iframe);
        }
        window.addEventListener('resize', syncBounds);
        window.addEventListener('scroll', syncBounds, true);
    }

    // The panel stays open until the Synth or Original button (or its close control) is pressed; clicks on the score do not close it.

    // Sync points can arrive after the song opened (a tab fetched with its sync data attaches them once the score is
    // ready). Until something has played, the sound the transport will use follows them: the Original recording.
    window.addEventListener(SYNC_CHANGED_EVENT, () => {
        if (!getSongKey() || playerState.hasStarted || playerState.isPlaying || isSynthPlaying()) return;
        applySyncedDefaults({ reload: false });
        if (songHasSyncPoints(getSongKey()) || songHasLocalAudio(getSongKey())) setActiveAudioMode('real');
        updatePlaybackControls();
    });

    updatePlaybackControls();
}


// --- Jam Mode remote control -----------------------------------------------

/** A new embed needs to be on the screen to play, so a Jam load or play opens the video sheet. */
function revealUntilPlaying() {
    showSheet();
}

let jamYouTubeMuted = false;
function applyJamYouTubeMute() {
    const iframe = document.getElementById('ytIframe');
    if (iframe?.dataset.loaded === 'true') {
        sendYouTubeMessage(iframe, { event: 'command', func: jamYouTubeMuted ? 'mute' : 'unMute', args: [] });
    }
}

export const jamYouTubeControl = {
    /** Jam host's "mute guests" option; re-applied on play since a reloaded embed resets it. */
    setMuted(on) {
        jamYouTubeMuted = Boolean(on);
        applyJamYouTubeMute();
    },
    snapshot() {
        return {
            videoId: playerState.currentVideoId,
            playing: reportedPlaying,
            buffering: reportedState === 3,
            timeSec: currentYouTubeTime(),
            rate: playerState.playbackRate || 1
        };
    },
    /** Whether this embed has started playing at least once (later starts aren't autoplay-gated). */
    hasPlayed: () => iframePlayed,
    /** Load `videoId` at `timeSec` without saving it as this song's choice. */
    load(videoId, { playing = false, timeSec = 0 } = {}) {
        if (activeSearchController) {
            activeSearchController.abort();
            activeSearchController = null;
        }
        playerState.isSearching = false;
        playerState.currentTime = Math.max(0, timeSec || 0);
        timeReportedAt = performance.now();
        loadCurrentTrack(playing, { videoId, source: 'jam' });
        if (videoId && playing) revealUntilPlaying();
    },
    play() {
        if (!playerState.currentVideoId) return;
        const iframe = document.getElementById('ytIframe');
        pauseSynthPlayer();
        clearSynthHighlights();
        setActiveAudioMode('youtube');
        if (iframe?.dataset.loaded === 'true') {
            if (jamYouTubeMuted) applyJamYouTubeMute();
            sendYouTubeMessage(iframe, { event: 'command', func: 'playVideo', args: [] });
            playerState.isPlaying = true;
            playerState.hasStarted = true;
            updatePlaybackControls();
        } else {
            loadCurrentTrack(true, { videoId: playerState.currentVideoId, source: 'jam' });
            if (jamYouTubeMuted) setTimeout(applyJamYouTubeMute, 800);
        }
        revealUntilPlaying();
    },
    pause() {
        pauseYouTube();
    },
    seek(timeSec) {
        const t = Math.max(0, timeSec || 0);
        playerState.currentTime = t;
        timeReportedAt = performance.now();
        const iframe = document.getElementById('ytIframe');
        if (iframe?.dataset.loaded === 'true') {
            sendYouTubeMessage(iframe, { event: 'command', func: 'seekTo', args: [t, true] });
        }
    },
    setRate(rate) {
        setYouTubePlaybackRate(rate);
    }
};

export function setYouTubePlaybackRate(rate) {
    if (!Number.isFinite(rate)) return;
    playerState.playbackRate = rate;
    const iframe = document.getElementById('ytIframe');
    if (iframe?.dataset.loaded === 'true') {
        sendYouTubeMessage(iframe, { event: 'command', func: 'setPlaybackRate', args: [rate] });
    }
}
