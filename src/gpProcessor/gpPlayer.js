// gpPlayer.js
// In-app artificial instrument (SoundFont synthesizer) player for Guitar Pro files
import { showToast } from '../utils/toast.js';
import { getDefaultPart } from '../audioSync/libraryAudio.js';
import { getSongPref, setSongPref } from '../utils/viewPrefs.js';
import { setMasterVolume } from '../utils/masterVolume.js';
import { clearOverrides } from '../utils/sessionOverrides.js';
import { showPanel, hidePanel, placePanel } from '../utils/readerPanels.js';
import { toggleYouTubePanel } from '../soundPlayer.js';
import { gpState, renderGPPage, applyGpTrackSelection } from './gpHandler.js';
import { getPagesPerView, isPhoneReader } from '../utils/viewModeUtils.js';
import { updateGlobalRewindButton, setActiveAudioMode } from '../utils/navigationUtils.js';
import { getInstrumentMode, getDefaultInstrumentMode, isTrackGuitar, isTrackBass } from '../utils/tuningUtils.js';
import { configureAudioSession, registerAudioContext, resumeTrackedAudioContexts, areTrackedAudioContextsRunning, recoverAudioContexts, endSynthContextCapture, forgetSynthContexts, onSynthContextState, isSynthContextDead } from '../utils/iosAudioUnlock.js';
import { showPlaying, showPaused, releaseMediaEntry, registerSoundControls, setPosition as setLockScreenPosition, setNowPlayingProvider } from '../utils/mediaControls.js';
import { fretboardController } from '../fretboard/fretboardController.js';
import { guardSynthOutput } from './synthOutputGuard.js';
import { applySoundFontsToApi } from '../soundFontStore.js';
import { getMinSectionBars } from '../utils/viewPrefs.js';
import { deriveSections } from './songSections.js';
import { createGlide } from '../utils/pagedScroll.js';
import { countFor, createTurnMark, getShowTurnCount, nextLine } from '../utils/turnCount.js';
import { showCountInBeat, hideCountInDisplay } from '../utils/countInDisplay.js';
import { buildBeatMap } from '../audioSync/beatMap.js';
import { buildScoreTimeline, playedBarsFromLookup, buildClickList, playedBeats, tickToScoreMs, scoreMsToTick } from '../audioSync/scorePositions.js';
import { drumHitTicks, clicksWithoutDrums, isDrumTrack, scoreHasDrums } from '../metronome/drumCoverage.js';
import { scheduleClickSound } from '../metronome/clickSound.js';
import { getDefaultMetronome, metronomeDefaultFor, getDefaultCountIn, normalizeCountInMode, nextCountInMode, shouldCountInForBar } from '../metronome/practiceDefaults.js';
import { createSynthPath } from '../audioSync/synthPath.js';

const STORAGE_KEY_SYNTH_VOLUME = 'majestic_synth_volume';

let initialSavedVolume = 1.0;
try {
    const storedVol = localStorage.getItem(STORAGE_KEY_SYNTH_VOLUME);
    if (storedVol !== null && !isNaN(parseFloat(storedVol))) {
        initialSavedVolume = Math.max(0, Math.min(1, parseFloat(storedVol)));
    }
} catch (_) {}

let currentApi = null;
let currentScore = null;

/** @param {object|null} score the score being opened; null for none, or a MIDI file (no "Without drums" there) */
function initialMetronomeState(score = null) {
    const defMetro = getDefaultMetronome();
    return {
        metronomeEnabled: metronomeDefaultFor(scoreHasDrums(score), defMetro) !== 'off',
        metronomeWithoutDrums: defMetro === 'drums'
    };
}

function initialCountInState() {
    const defCountIn = getDefaultCountIn();
    return {
        countInMode: defCountIn,
        countInEnabled: defCountIn !== 'off'
    };
}

const initMetro = initialMetronomeState();
const initCountIn = initialCountInState();

export const synthPlayerState = {
    isOpen: false,
    isPlaying: false,
    isReady: false,
    hasPlayed: false,
    soundFontLoaded: false,
    currentTime: 0,
    endTime: 0,
    playbackSpeed: 1.0,
    metronomeEnabled: initMetro.metronomeEnabled,
    metronomeWithoutDrums: initMetro.metronomeWithoutDrums,
    countInMode: initCountIn.countInMode,
    countInEnabled: initCountIn.countInEnabled,
    masterVolume: initialSavedVolume,
    trackMode: 'fullBand',
    audioSyncAvailable: false,
    audioSyncEnabled: false,
    loopEnabled: false,
    loopStartMeasure: 1,
    loopEndMeasure: 1
};

// --- Output latency compensation -----------------------------------------
// Bluetooth speakers play audio late, so visuals (cursor, scroll, fretboard) are delayed by the
// same amount while playing. Applies to synth and embedded audio; YouTube is not synced.
const STORAGE_KEY_AUDIO_LATENCY = 'majestic.audioLatencyMs';
const MAX_AUDIO_LATENCY_MS = 1000;
let audioLatencyMs = 0;
try {
    const saved = parseInt(localStorage.getItem(STORAGE_KEY_AUDIO_LATENCY), 10);
    if (Number.isFinite(saved)) audioLatencyMs = Math.max(0, Math.min(MAX_AUDIO_LATENCY_MS, saved));
} catch (_) {}
let pendingVisuals = [];

/** Run a visual update now, or after the audio latency while playing. Order is preserved. */
function deferVisual(fn) {
    // AlphaTab places the first glide as playback starts, before our own state flag is set: its own state counts too,
    // or the cursor would leave the first beat a latency early
    const playing = synthPlayerState.isPlaying || currentApi?.playerState === 1;
    if (!audioLatencyMs || !playing) { fn(); return; }
    const entry = { fn, timer: 0 };
    entry.timer = setTimeout(() => {
        pendingVisuals = pendingVisuals.filter(e => e !== entry);
        fn();
    }, audioLatencyMs);
    pendingVisuals.push(entry);
}

/** Run queued visual updates immediately (pause, stop, latency change) so nothing lands late. */
function flushDeferredVisuals() {
    const queue = pendingVisuals;
    pendingVisuals = [];
    for (const e of queue) { clearTimeout(e.timer); e.fn(); }
}

export function getAudioLatencyMs() { return audioLatencyMs; }

export function setAudioLatencyMs(ms) {
    const v = Math.max(0, Math.min(MAX_AUDIO_LATENCY_MS, Math.round(Number(ms) || 0)));
    flushDeferredVisuals();
    audioLatencyMs = v;
    try { localStorage.setItem(STORAGE_KEY_AUDIO_LATENCY, String(v)); } catch (_) {}
}

// --- Jam Mode hooks -------------------------------------------------------
// Jam code subscribes to transport events and may intercept local transport
// actions (host lead time, controller commands, follower lock) without being
// sprinkled through the playback functions.
const transportListeners = new Set();
let transportInterceptor = null;
// Last known song position (speed independent) and when it was valid, from position events
// and Jam seeks. WebKit fires position events less often, so extrapolate from here.
let lastPositionSongMs = 0;
let lastPositionEventAt = 0;
let jamMuted = false; // Jam host muted guests: synth stays silent regardless of the volume slider
let silentSynth = false; // Silent (scroll only) mode on text tabs: synth notes muted while clickContext plays metronome/count-in
let soundOff = false; // Sound Off (Sound panel): the synth stays silent and Play only moves the cursor and the page; the click still sounds
const effectiveVolume = () => (jamMuted || silentSynth || soundOff || castMuted ? 0 : synthPlayerState.masterVolume);

// While casting the TV has the sound and this device only keeps the place. Not Sound off: that is the person's own switch, and the
// sound buttons are disabled while it is on.
let castMuted = false;
export function setCastMuted(muted) {
    castMuted = Boolean(muted);
    if (currentApi) {
        try { currentApi.masterVolume = effectiveVolume(); } catch (_) {}
    }
}

export function setSoundOff(off) {
    soundOff = Boolean(off);
    if (currentApi) {
        try { currentApi.masterVolume = effectiveVolume(); } catch (_) {}
    }
}
export const isSoundOff = () => soundOff;

export function setSilentSynthMode(silent) {
    silentSynth = Boolean(silent);
    if (currentApi) {
        try { currentApi.masterVolume = effectiveVolume(); } catch (_) {}
    }
}
let jamAudioTracks = null; // Jam host assigned this device track indices: only those are audible
let jamMuteTracks = null; // Jam host: tracks assigned to others, silenced on this unassigned device
let jamViewTracks = null; // Jam host assigned this device track indices: only those are shown
let jamPrevViewTracks = null; // tracks that were visible before the Jam view restriction
let warmUpPaused = false; // the warm-up has already paused the synth (its brief settle window), so a takeover must really play
let warmingUp = false; // muted Jam Mode warm-up play in progress; player events are suppressed
let warmedUp = false; // true once warmUp() has completed for the attached api

// AlphaTab's timePosition is wall-clock time at the current playback speed (it doubles when
// speed halves). Jam Mode syncs on speed-independent song time instead: raw ms x speed.
function currentSpeedFactor() {
    return Number(currentApi?.playbackSpeed) || synthPlayerState.playbackSpeed || 1;
}

function toSongMs(rawMs) {
    return (rawMs || 0) * currentSpeedFactor();
}

/**
 * Subscribe to transport events: 'state' | 'position' | 'speed' | 'loop' | 'metronome' | 'countIn'.
 * Returns an unsubscribe function.
 */
export function onTransportEvent(cb) {
    transportListeners.add(cb);
    return () => transportListeners.delete(cb);
}

function emitTransportEvent(type, detail = {}) {
    transportListeners.forEach((cb) => {
        try { cb({ type, ...detail }); } catch (e) { console.error('[Synth Player] transport listener error:', e); }
    });
}

/**
 * Install (or clear with null) a function `(action, payload) => boolean` that is
 * consulted before local play/pause, seek (ms or beat-click tick), rewind and speed actions. Returning true
 * means the action was handled and the local player must not act on it.
 */
export function setTransportInterceptor(fn) {
    transportInterceptor = typeof fn === 'function' ? fn : null;
}

export function interceptTransport(action, payload) {
    if (!transportInterceptor) return false;
    try { return Boolean(transportInterceptor(action, payload)); } catch (e) {
        console.error('[Synth Player] transport interceptor error:', e);
        return false;
    }
}

export function syncSynthTrackModeLabels() {
    const isBass = getInstrumentMode() === 'bass';
    const soloLabel = document.getElementById('synthTrackGuitarsOnlyLabel') || document.querySelector('label[for="synthTrackGuitarsOnly"]');
    const muteLabel = document.getElementById('synthTrackNoGuitarsLabel') || document.querySelector('label[for="synthTrackNoGuitars"]');
    if (soloLabel) soloLabel.textContent = isBass ? 'Bass Only' : 'Guitars Only';
    if (muteLabel) muteLabel.textContent = isBass ? 'No Bass' : 'No Guitars';
    // The default part in Settings is for every song, so it follows the default instrument, not this file's
    const defaultPart = document.querySelector('label[for="defaultPartSolo"]');
    if (defaultPart) defaultPart.textContent = getDefaultInstrumentMode() === 'bass' ? 'Bass' : 'Guitars';
}

function applySynthTrackMode() {
    if (!currentApi || !currentScore?.tracks) return;

    syncSynthTrackModeLabels();

    if (jamAudioTracks) {
        const audible = currentScore.tracks.map((_, i) => i).filter(i => jamAudioTracks.includes(i));
        const silent = currentScore.tracks.map((_, i) => i).filter(i => !jamAudioTracks.includes(i));
        if (silent.length) currentApi.changeTrackMute(silent, true);
        if (audible.length) currentApi.changeTrackMute(audible, false);
        applyMixerVolumes();
        return;
    }
    if (jamMuteTracks) {
        const all = currentScore.tracks.map((_, i) => i);
        const silent = all.filter(i => jamMuteTracks.includes(i));
        const audible = all.filter(i => !jamMuteTracks.includes(i));
        if (silent.length) currentApi.changeTrackMute(silent, true);
        if (audible.length) currentApi.changeTrackMute(audible, false);
        applyMixerVolumes();
        return;
    }

    applyMixerToApi();
    syncTrackModeFromMixer();
}

// --- Per-track mixer ------------------------------------------------------
// Volume is a multiplier (1 = the song's level), pan is AlphaTab's 0-16 balance (8 = center).
// The Audio Tracks selector is a preset over the mute flags, so both views stay in step.
const MIXER_DEFAULT = Object.freeze({ volume: 1, pan: 8, mute: false, solo: false });
const mixerListeners = new Set();
let mixerState = new Map(); // track index -> { volume, pan, mute, solo }
let panReloadTimer = null;
// Jam client: the host's mix as { trackIndex: { volume, pan, mute, solo } }, omitting tracks left at default.
// While set, the local mixer is locked and this device's own mix is parked in localMixerBackup.
let jamHostMixer = null;
let localMixerBackup = null;
let midiChannels = null; // active MIDI channels [{ channel, name }] when playing a multi-channel MIDI file

function mixerFor(index) {
    if (!mixerState.has(index)) {
        // Tracks keep the pan stored in the file as their starting point
        const track = currentScore?.tracks?.[index];
        const pan = track?.playbackInfo?.balance ?? MIXER_DEFAULT.pan;
        const entry = { ...MIXER_DEFAULT, pan, defaultPan: pan };
        const host = jamHostMixer?.[index];
        if (host) {
            Object.assign(entry, hostMixEntry(host, pan));
            if (track && entry.pan !== pan) {
                track.playbackInfo.balance = entry.pan;
                schedulePanReload();
            }
        }
        mixerState.set(index, entry);
    }
    return mixerState.get(index);
}

function hostMixEntry(host, defaultPan) {
    return {
        volume: Math.min(1.5, Math.max(0, Number(host.volume ?? 1))),
        pan: Math.min(16, Math.max(0, Math.round(Number(host.pan ?? defaultPan)))),
        mute: Boolean(host.mute),
        solo: Boolean(host.solo)
    };
}

/** The mix as a sparse { trackIndex: { volume, pan, mute, solo } } holding only tracks that differ from default. */
export function getMixerSnapshot() {
    const snap = {};
    mixerState.forEach((m, i) => {
        if (m.volume !== 1 || m.pan !== m.defaultPan || m.mute || m.solo) {
            snap[i] = { volume: m.volume, pan: m.pan, mute: m.mute, solo: m.solo };
        }
    });
    return snap;
}

/** Jam client: follow the host's mix (null returns to this device's own). The mixer UI is locked meanwhile. */
function setHostMixer(snapshot) {
    let panChanged = false;
    const setPan = (track, pan) => {
        if (track.playbackInfo.balance !== pan) {
            track.playbackInfo.balance = pan;
            panChanged = true;
        }
    };
    if (snapshot) {
        if (!jamHostMixer) localMixerBackup = new Map([...mixerState].map(([k, v]) => [k, { ...v }]));
        jamHostMixer = snapshot;
        (currentScore?.tracks || []).forEach((track, i) => {
            const m = mixerFor(i);
            const host = snapshot[i];
            const next = host ? hostMixEntry(host, m.defaultPan) : { ...MIXER_DEFAULT, pan: m.defaultPan };
            Object.assign(m, next);
            setPan(track, m.pan);
        });
    } else if (jamHostMixer) {
        jamHostMixer = null;
        mixerState = localMixerBackup || new Map();
        localMixerBackup = null;
        (currentScore?.tracks || []).forEach((track, i) => setPan(track, mixerFor(i).pan));
    } else {
        return;
    }
    if (panChanged) schedulePanReload();
    applySynthTrackMode();
    emitMixerChange();
}

function isTargetTrack(track) {
    return getInstrumentMode() === 'bass' ? isTrackBass(track) : isTrackGuitar(track);
}

function emitMixerChange() {
    mixerListeners.forEach((cb) => {
        try { cb(); } catch (e) { console.error('[Synth Player] mixer listener error:', e); }
    });
}

/** Subscribe to mixer changes (including ones made through the Audio Tracks selector). */
export function onMixerChange(cb) {
    mixerListeners.add(cb);
    return () => mixerListeners.delete(cb);
}

/** Tracks with their current mixer settings, or [] when no score is loaded. */
export function getMixerTracks() {
    if (midiChannels) {
        return midiChannels.map((c, i) => ({
            index: i,
            channel: c.channel,
            name: c.name,
            isTarget: false,
            ...mixerFor(i)
        }));
    }
    return (currentScore?.tracks || []).map((t, i) => ({
        index: i,
        name: t.name || `Track ${i + 1}`,
        isTarget: isTargetTrack(t),
        ...mixerFor(i)
    }));
}

function applyMixerVolumes() {
    (currentScore?.tracks || []).forEach((track, i) => {
        try { currentApi.changeTrackVolume([track], mixerFor(i).volume); } catch (_) {}
    });
}

function applyMixerToApi() {
    if (midiChannels) {
        const player = currentApi?.player;
        if (!player) return;
        midiChannels.forEach((c, i) => {
            const m = mixerFor(i);
            try {
                player.setChannelMute?.(c.channel, m.mute);
                player.setChannelSolo?.(c.channel, m.solo);
                player.setChannelVolume?.(c.channel, m.volume);
            } catch (e) {
                console.warn('[Synth Player] MIDI mixer apply failed:', e);
            }
        });
        return;
    }
    if (!currentApi || !currentScore?.tracks) return;
    const api = currentApi;
    currentScore.tracks.forEach((track, i) => {
        const m = mixerFor(i);
        try {
            api.changeTrackMute([track], m.mute);
            api.changeTrackSolo([track], m.solo);
            api.changeTrackVolume([track], m.volume);
        } catch (e) {
            console.warn('[Synth Player] mixer apply failed:', e);
        }
    });
}

export function reapplySynthMixer() {
    applyMixerToApi();
}

function syncTrackModeFromMixer() {
    const tracks = currentScore?.tracks || [];
    const targets = tracks.map((t, i) => i).filter(i => isTargetTrack(tracks[i]));
    const others = tracks.map((_, i) => i).filter(i => !targets.includes(i));
    const anySolo = tracks.some((_, i) => mixerFor(i).solo);
    const allMuted = (list) => list.length > 0 && list.every(i => mixerFor(i).mute);
    const noneMuted = (list) => list.every(i => !mixerFor(i).mute);
    let mode = null; // null = custom mix, no preset highlighted
    if (!anySolo) {
        if (noneMuted(targets) && noneMuted(others)) mode = 'fullBand';
        else if (allMuted(targets) && noneMuted(others)) mode = 'noGuitars';
        else if (allMuted(others) && noneMuted(targets)) mode = 'guitarsOnly';
    }
    synthPlayerState.trackMode = mode || 'custom';
    document.querySelectorAll('input[name="synthTrackMode"]').forEach(radio => {
        radio.checked = radio.value === mode;
    });
}

/**
 * Can the tracks make Backing and Guitars (Bass in bass mode): a track of the instrument to hear alone, and another left
 * without it. In a file of guitars only, Backing would be silent and Guitars the full band.
 */
export function canSoloTracks() {
    const tracks = currentScore?.tracks || [];
    const targets = tracks.filter((t) => isTargetTrack(t)).length;
    return targets > 0 && targets < tracks.length;
}

/** Audio Tracks selector: set the mute flags for a preset (clears solos). */
function applyTrackModePreset(mode) {
    if (jamHostMixer) { syncTrackModeFromMixer(); return; }
    (currentScore?.tracks || []).forEach((track, i) => {
        const m = mixerFor(i);
        const target = isTargetTrack(track);
        m.solo = false;
        m.mute = mode === 'noGuitars' ? target : mode === 'guitarsOnly' ? !target : false;
    });
    applySynthTrackMode();
    emitMixerChange();
}

/** A Guitar Pro file opens on the default part when its tracks can make it, else on the full band. */
function applyDefaultPart() {
    const part = getDefaultPart();
    if (part !== 'original' && canSoloTracks()) applyTrackModePreset(part === 'solo' ? 'guitarsOnly' : 'noGuitars');
}

// The synth mix (and so the part heard) is remembered for the song, with its View choices (viewPrefs.js). Only what the
// person changed is saved: never a Jam restriction or the default part applied on open.
function rememberSongMix() {
    if (jamHostMixer || jamAudioTracks || jamMuteTracks) return;
    const snap = getMixerSnapshot();
    const asOpened = !Object.keys(snap).length && getDefaultPart() === 'original';
    setSongPref('synthMix', asOpened ? undefined : snap, undefined);
}

/** Puts the song's remembered mix on the tracks. False when it has none. */
function restoreSongMix() {
    const snap = getSongPref('synthMix');
    if (!snap || jamHostMixer) return false;
    const count = midiChannels ? midiChannels.length : (currentScore?.tracks?.length || 0);
    let panChanged = false;
    for (let i = 0; i < count; i++) {
        const m = mixerFor(i);
        const saved = snap[i];
        Object.assign(m, saved ? hostMixEntry(saved, m.defaultPan ?? m.pan) : { ...MIXER_DEFAULT, pan: m.defaultPan ?? m.pan });
        const track = midiChannels ? null : currentScore.tracks[i];
        if (track && track.playbackInfo.balance !== m.pan) {
            track.playbackInfo.balance = m.pan;
            panChanged = true;
        }
    }
    if (panChanged) schedulePanReload();
    if (midiChannels) applyMixerToApi();
    else applySynthTrackMode();
    syncTrackModeFromMixer();
    emitMixerChange();
    return true;
}

/** Change one track's mixer settings: any of { volume, pan, mute, solo }. */
export function setTrackMixer(index, patch) {
    if (midiChannels) {
        if (!midiChannels[index] || jamHostMixer) return;
        const m = mixerFor(index);
        if (patch.volume !== undefined) m.volume = Math.min(1.5, Math.max(0, patch.volume));
        if (patch.mute !== undefined) m.mute = Boolean(patch.mute);
        if (patch.solo !== undefined) m.solo = Boolean(patch.solo);
        applyMixerToApi();
        emitMixerChange();
        rememberSongMix();
        return;
    }
    const track = currentScore?.tracks?.[index];
    if (!track || jamAudioTracks || jamMuteTracks || jamHostMixer) return;
    const m = mixerFor(index);
    if (patch.volume !== undefined) m.volume = Math.min(1.5, Math.max(0, patch.volume));
    if (patch.mute !== undefined) m.mute = Boolean(patch.mute);
    if (patch.solo !== undefined) m.solo = Boolean(patch.solo);
    if (patch.pan !== undefined) {
        m.pan = Math.min(16, Math.max(0, Math.round(patch.pan)));
        track.playbackInfo.balance = m.pan;
        schedulePanReload();
    }
    applySynthTrackMode();
    emitMixerChange();
    rememberSongMix();
}

/** Clear every track back to full volume, centered, unmuted and unsoloed. */
export function resetMixer() {
    if (jamHostMixer) return;
    if (midiChannels) {
        midiChannels.forEach((_, i) => mixerState.set(i, { ...MIXER_DEFAULT }));
        try { currentApi?.player?.resetChannelStates?.(); } catch (_) {}
        applyMixerToApi();
        emitMixerChange();
        rememberSongMix();
        return;
    }
    let panChanged = false;
    (currentScore?.tracks || []).forEach((track, i) => {
        const { defaultPan } = mixerFor(i);
        if (mixerFor(i).pan !== defaultPan) {
            track.playbackInfo.balance = defaultPan;
            panChanged = true;
        }
        mixerState.set(i, { ...MIXER_DEFAULT, pan: defaultPan, defaultPan });
    });
    if (panChanged) schedulePanReload();
    applySynthTrackMode();
    emitMixerChange();
    rememberSongMix();
}

// Pan is baked into the generated MIDI, so a change regenerates it. Keep the playhead and
// play state across the reload, then reapply the rest of the mix.
function schedulePanReload() {
    clearTimeout(panReloadTimer);
    panReloadTimer = setTimeout(() => {
        const api = currentApi;
        if (!api || typeof api.loadMidiForScore !== 'function') return;
        const tick = api.tickPosition;
        const wasPlaying = synthPlayerState.isPlaying;
        if (wasPlaying) { try { api.pause(); } catch (_) {} }
        api.loadMidiForScore();
        const restore = () => {
            if (currentApi !== api) return;
            applyMixerToApi();
            try { api.tickPosition = tick; } catch (_) {}
            if (wasPlaying) api.play();
        };
        // Not midiLoaded.on: AlphaTab 1.8.4 recurses forever in its loadedMidiInfo getter once a MIDI is loaded.
        setTimeout(restore, 400);
    }, 250);
}

/**
 * Toggle the soundfont between full band and muting the guitars (or bass in bass mode).
 * Returns the new track mode, or null when the synth isn't available.
 */
export function toggleSynthNoGuitars() {
    if (!currentApi || !currentScore?.tracks || jamAudioTracks || jamMuteTracks || jamHostMixer) return null;
    if (synthPlayerState.trackMode !== 'noGuitars' && !canSoloTracks()) return null;
    applyTrackModePreset(synthPlayerState.trackMode === 'noGuitars' ? 'fullBand' : 'noGuitars');
    rememberSongMix();
    return synthPlayerState.trackMode;
}

/** Applies (or lifts) the Jam host's "only show assigned tracks" restriction on the rendered score. */
export function reapplyJamTrackView() {
    const api = currentApi;
    if (!api?.score?.tracks) return;
    const valid = (jamViewTracks || []).filter(i => api.score.tracks[i]);
    if (valid.length) {
        if (!jamPrevViewTracks) jamPrevViewTracks = (api.tracks || []).map(t => t.index);
        applyGpTrackSelection(valid);
    } else if (jamPrevViewTracks) {
        const prev = jamPrevViewTracks.filter(i => api.score.tracks[i]);
        jamPrevViewTracks = null;
        if (prev.length) applyGpTrackSelection(prev);
    }
}

function isWithinLoopRange() {
    if (!currentApi || !currentScore?.masterBars?.length) return false;
    const firstBar = currentScore.masterBars[synthPlayerState.loopStartMeasure - 1];
    const lastBar = currentScore.masterBars[synthPlayerState.loopEndMeasure - 1];
    if (!firstBar || !lastBar) return false;
    if (typeof firstBar.startMs === 'number' && typeof lastBar.endMs === 'number') {
        const currentSongMs = toSongMs(currentApi.timePosition ?? synthPlayerState.currentTime ?? 0);
        return currentSongMs >= firstBar.startMs && currentSongMs < lastBar.endMs;
    }
    const startTick = firstBar.start;
    const endTick = lastBar.start + lastBar.calculateDuration();
    const currentTick = currentApi.tickPosition ?? 0;
    return currentTick >= startTick && currentTick < endTick;
}

function seekToLoopStart() {
    const firstBar = currentScore?.masterBars?.[synthPlayerState.loopStartMeasure - 1];
    if (currentApi && firstBar) {
        if (typeof firstBar.startMs === 'number') {
            const targetMs = firstBar.startMs / currentSpeedFactor();
            currentApi.timePosition = targetMs;
            synthPlayerState.currentTime = targetMs;
        } else {
            currentApi.tickPosition = firstBar.start;
        }
    }
}

export function applyLoopSettings() {
    if (!currentApi) return;
    cancelPendingClicks();
    clickLastNow = null;
    emitTransportEvent('loop', {
        enabled: synthPlayerState.loopEnabled,
        startMeasure: synthPlayerState.loopStartMeasure,
        endMeasure: synthPlayerState.loopEndMeasure
    });
    if (synthPlayerState.loopEnabled && currentScore?.masterBars?.length) {
        const firstBar = currentScore.masterBars[synthPlayerState.loopStartMeasure - 1];
        const lastBar = currentScore.masterBars[synthPlayerState.loopEndMeasure - 1];
        if (firstBar && lastBar) {
            if (typeof firstBar.startMs === 'number' && typeof lastBar.endMs === 'number') {
                currentApi.isLooping = false;
                currentApi.playbackRange = null;
                return;
            }
            const startTick = firstBar.start;
            const endTick = lastBar.start + lastBar.calculateDuration();
            currentApi.playbackRange = { startTick, endTick };
            currentApi.isLooping = true;
            return;
        }
    }
    currentApi.isLooping = false;
    currentApi.playbackRange = null;
}

/**
 * Format milliseconds into M:SS or MM:SS string
 */
function formatTime(ms) {
    if (!ms || isNaN(ms) || ms < 0) return '0:00';
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/** The only part of the player's UI that changes as the synth plays. Written once a second, when the text changes. */
function updateTimeDisplay() {
    const el = document.getElementById('synthTimeDisplay');
    if (!el) return;
    const text = `${formatTime(synthPlayerState.currentTime)} / ${formatTime(synthPlayerState.endTime)}`;
    if (el.textContent !== text) el.textContent = text;
}

/**
 * Update the Top Bar and Panel UI elements. For changes of state only, not for each position event: it rebuilds the
 * section chips and searches the whole document, which on a long score takes most of the time between two events.
 */
export function updateSynthUI() {
    const metronomeQuickBtn = document.getElementById('synthMetronomeQuickBtn');
    const speedBadge = document.getElementById('synthSpeedBadge');
    const loopSwitch = document.getElementById('synthLoopSwitch');
    const loopStartInput = document.getElementById('synthLoopStartMeasure');
    const loopEndInput = document.getElementById('synthLoopEndMeasure');
    const hasScore = Boolean(currentApi);
    const canPlay = Boolean(currentApi && (synthPlayerState.isReady || synthPlayerState.soundFontLoaded || currentApi?.isReadyForPlayback || currentApi?.isSoundFontLoaded));
    const measureCount = currentScore?.masterBars?.length || 1;

    updateGlobalRewindButton();

    if (metronomeQuickBtn) {
        metronomeQuickBtn.disabled = !canPlay;
        if (synthPlayerState.metronomeEnabled) {
            metronomeQuickBtn.classList.add('active');
        } else {
            metronomeQuickBtn.classList.remove('active');
        }
    }

    syncMetronomeChoice();
    syncCountInChoice();

    updateTimeDisplay();

    if (speedBadge) {
        const tempo = currentScore?.tempo || currentScore?.masterBars?.[0]?.tempoAutomation?.value || 120;
        const currentBpm = Math.round(tempo * synthPlayerState.playbackSpeed);
        speedBadge.textContent = `${Math.round(synthPlayerState.playbackSpeed * 100)}% (${currentBpm} bpm)`;
    }

    if (loopSwitch) {
        loopSwitch.checked = synthPlayerState.loopEnabled;
        loopSwitch.disabled = !hasScore;
    }

    if (loopStartInput && loopEndInput) {
        synthPlayerState.loopStartMeasure = Math.min(measureCount, Math.max(1, synthPlayerState.loopStartMeasure));
        synthPlayerState.loopEndMeasure = Math.min(measureCount, Math.max(1, synthPlayerState.loopEndMeasure));
        loopStartInput.min = '1';
        loopStartInput.max = String(measureCount);
        loopStartInput.value = String(synthPlayerState.loopStartMeasure);
        loopStartInput.disabled = !hasScore;
        loopEndInput.min = '1';
        loopEndInput.max = String(measureCount);
        loopEndInput.value = String(synthPlayerState.loopEndMeasure);
        loopEndInput.disabled = !hasScore;
    }

    // Update section chips
    const sectionsContainer = document.getElementById('synthSectionsContainer');
    const sectionChips = document.getElementById('synthSectionChips');
    if (sectionsContainer && sectionChips && currentScore?.masterBars) {
        const { parts } = deriveSections(currentScore.masterBars, { minBars: getMinSectionBars() });
        if (parts.length > 0) {
            sectionsContainer.style.display = '';
            sectionChips.innerHTML = parts.map((part, idx) => {
                const isSelected = synthPlayerState.loopEnabled &&
                    synthPlayerState.loopStartMeasure === part.startBar &&
                    synthPlayerState.loopEndMeasure === part.endBar;
                const partLabel = String(part.name || part.short || `Part ${idx + 1}`).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
                return `<button type="button" class="chipbtn ${isSelected ? 'on' : ''}" data-part-idx="${idx}"><span>${partLabel}</span></button>`;
            }).join('');
            sectionChips.querySelectorAll('.chipbtn').forEach(btn => {
                btn.addEventListener('click', () => {
                    const idx = parseInt(btn.dataset.partIdx, 10);
                    const part = parts[idx];
                    if (!part) return;
                    synthPlayerState.loopStartMeasure = part.startBar;
                    synthPlayerState.loopEndMeasure = part.endBar;
                    synthPlayerState.loopEnabled = true;
                    applyLoopSettings();
                    // Clicking a part moves to it, also while audio plays; the recording follows the cursor
                    // (MIDI timeline: the first time the bar is played, repeats expanded)
                    const startPlayed = getMidiTickLookup(currentApi)?.masterBars?.find(b => b.masterBar.index === part.startBar - 1);
                    if (currentApi && startPlayed) {
                        currentApi.tickPosition = startPlayed.start;
                        userSeekListeners.forEach((cb) => { try { cb(startPlayed.start); } catch (e) { console.error('[Synth Player] seek listener error:', e); } });
                    }
                    updateSynthUI();
                });
            });
        } else {
            sectionsContainer.style.display = 'none';
        }
    }

    // Update speed button active classes
    const speedButtons = document.querySelectorAll('#synthSpeedButtons button');
    speedButtons.forEach(btn => {
        const speedVal = parseFloat(btn.dataset.speed);
        if (Math.abs(speedVal - synthPlayerState.playbackSpeed) < 0.005) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });

    const trackModeContainer = document.getElementById('synthTrackModeContainer');
    const trackModeRadios = document.querySelectorAll('input[name="synthTrackMode"]');

    if (trackModeContainer) {
        if (synthPlayerState.audioSyncAvailable && synthPlayerState.audioSyncEnabled) {
            trackModeContainer.classList.add('opacity-50');
            trackModeRadios.forEach(r => r.disabled = true);
        } else {
            trackModeContainer.classList.remove('opacity-50');
            trackModeRadios.forEach(r => r.disabled = !canPlay);
        }
    }

    const volumeSlider = document.getElementById('synthVolumeSlider');
    const volumeBadge = document.getElementById('synthVolumeBadge');
    if (volumeSlider) {
        volumeSlider.value = String(Math.round(synthPlayerState.masterVolume * 100));
        volumeSlider.disabled = !canPlay || volumeSlider.dataset.mediaLocked === '1';
    }
    if (volumeBadge) {
        volumeBadge.textContent = `${Math.round(synthPlayerState.masterVolume * 100)}%`;
    }
}

const playedBeatState = { beat: null, shownBeat: null };

// ---- Where the player is in the tab, kept on the newest recent so the library can resume there ----
let savedPositionBar = 0;
let lastPositionSaveAt = 0;

let noted = { bar: 0, total: 0 };
let pendingResumeBar = 0;
let pendingSeekTimer = null;

function clearPendingSeekTimer() {
    if (pendingSeekTimer) {
        clearInterval(pendingSeekTimer);
        pendingSeekTimer = null;
    }
}

/** Records a bar to seek to as soon as the next score's player is ready (used by Library Resume). */
export function setPendingResumeBar(bar) {
    const n = Number(bar) || 0;
    pendingResumeBar = n > 1 ? n : 0;
}

/** Clears any unconsumed resume bar (for example if Resume failed or opened a non-GP file). */
export function clearPendingResumeBar() {
    pendingResumeBar = 0;
    clearPendingSeekTimer();
}

function seekApiToBar(api, score, bar) {
    const total = score?.masterBars?.length || 0;
    if (!api || !total || api.isReadyForPlayback !== true || warmingUp) return false;
    const lookup = getMidiTickLookup(api);
    if (!lookup) return false;
    const targetBar = Math.max(1, Math.min(total, Math.round(Number(bar) || 1)));
    const mb = score.masterBars[targetBar - 1];
    if (!mb) return false;

    let tick = mb.start;
    try {
        const t = lookup.getMasterBarStart?.(mb);
        if (typeof t === 'number' && !Number.isNaN(t)) tick = t;
    } catch (_) { /* notation tick */ }

    api.tickPosition = tick;
    let timePos = api.timePosition || 0;
    if (tick > 0 && !timePos && typeof mb.startMs === 'number') {
        timePos = mb.startMs / currentSpeedFactor();
    }
    synthPlayerState.currentTime = timePos;
    updateSynthUI();

    noted = { bar: targetBar, total };
    savedPositionBar = 0;
    savePlaybackPosition(true);
    followSeekToBar(tick, targetBar - 1);
    emitTransportEvent('position', {
        timeMs: toSongMs(synthPlayerState.currentTime),
        tick,
        endMs: toSongMs(synthPlayerState.endTime),
        playing: synthPlayerState.isPlaying
    });
    return true;
}

/** Applies any pending resume bar if the attached player is ready; returns true if applied. */
export function applyPendingResumeBar() {
    if (!pendingResumeBar) return false;
    const { api, score } = getPlayerContext();
    if (!seekApiToBar(api, score, pendingResumeBar)) return false;
    pendingResumeBar = 0;
    clearPendingSeekTimer();
    return true;
}

/** The ruler reports the bar the cursor is in (every position event, seeks included). */
export function notePlaybackBar(bar, total) {
    noted = { bar, total };
    savePlaybackPosition();
}

/** Saves the noted bar on the newest recent. Throttled unless `force`, which leaving the tab uses. */
export function savePlaybackPosition(force = false) {
    const { bar, total } = noted;
    if (!bar || !total) return;
    const now = Date.now();
    if (!force && (bar === savedPositionBar || now - lastPositionSaveAt < 2000)) return;
    if (force && bar === savedPositionBar) return;
    savedPositionBar = bar;
    lastPositionSaveAt = now;
    import('../libraryStore.js').then((m) => m.updateRecentPosition(bar, total)).catch(() => {});
}

/** Moves the cursor to a bar once the score has loaded (a resume opens the tab first, then calls this). */
export function seekToBarWhenReady(bar, timeoutMs = 25000) {
    setPendingResumeBar(bar);
    clearPendingSeekTimer();
    if (!pendingResumeBar || applyPendingResumeBar()) return;
    const started = Date.now();
    pendingSeekTimer = setInterval(() => {
        if (!pendingResumeBar || applyPendingResumeBar() || Date.now() - started > timeoutMs) {
            clearPendingSeekTimer();
        }
    }, 50);
}


import { READER_CURSOR_WIDTH, buildPillVPath } from '../utils/readerCursorShape.js';
export { READER_CURSOR_WIDTH, buildPillVPath };

/**
 * Get AlphaTab's MidiTickLookup instance if available
 */
export function getMidiTickLookup(api) {
    if (!api) return null;
    if (api.tickLookup) return api.tickLookup;
    if (typeof alphaTab !== 'undefined' && alphaTab.midi?.MidiTickLookup) {
        for (const k in api) {
            try {
                if (api[k] instanceof alphaTab.midi.MidiTickLookup) return api[k];
            } catch (_) {}
        }
    }
    return api.Qw || null;
}

/**
 * Get the exact playback tick in the MIDI timeline for a beat, accounting for repeats
 */
export function getPlaybackTickForBeat(beat, api) {
    if (!beat) return 0;
    const lookup = getMidiTickLookup(api);
    if (lookup && typeof lookup.getBeatStart === 'function') {
        try {
            const tick = lookup.getBeatStart(beat);
            if (typeof tick === 'number' && !isNaN(tick)) {
                return tick;
            }
        } catch (_) {}
    }
    const masterBar = beat.voice?.bar?.masterBar;
    const masterBarStart = masterBar?.start ?? 0;
    return masterBarStart + (beat.playbackStart ?? 0);
}

// Called with the playback tick whenever the user puts the cursor somewhere (a click on the score), after the
// cursor has moved. Audio sync uses it to move the recording to match.
const userSeekListeners = new Set();
export function onUserSeekTick(cb) {
    userSeekListeners.add(cb);
    return () => userSeekListeners.delete(cb);
}

// While set, a click on a beat goes to `fn(beat, event)` instead of moving the cursor (tap mode for audio sync)
let scoreClickOverride = null;
export function setScoreClickOverride(fn) {
    scoreClickOverride = typeof fn === 'function' ? fn : null;
}

// Manual scrolling (incl. inertial momentum) takes priority over playback follow, otherwise both write scrollTop and the sheet jitters
const USER_SCROLL_IDLE_MS = 150;
const USER_SCROLL_GRACE_MS = 2000;
let userScrollingUntil = 0;
let userScrollHeld = false;
let userScrollOutput = null;

function bumpUserScroll(ms) {
    userScrollingUntil = Math.max(userScrollingUntil, performance.now() + ms);
}

let lastScrollCheckAt = 0;
const SCROLL_CHECK_MIN_MS = 120;
// master bar index -> staff system, per bounds lookup (rebuilt on every re-render)
let systemByBarLookup = null;
let systemByBar = null;

function findStaffSystemForBar(boundsLookup, barIndex) {
    if (systemByBarLookup !== boundsLookup || !systemByBar) {
        systemByBarLookup = boundsLookup;
        systemByBar = new Map();
        for (const sys of boundsLookup.staffSystems) {
            for (const b of (sys.bars || [])) {
                if (!systemByBar.has(b.index)) systemByBar.set(b.index, sys);
            }
        }
    }
    return systemByBar.get(barIndex) || null;
}

function watchUserScroll(output) {
    if (userScrollOutput === output) return;
    userScrollOutput = output;
    const hold = () => { userScrollHeld = true; bumpUserScroll(USER_SCROLL_IDLE_MS); };
    const release = () => { userScrollHeld = false; bumpUserScroll(USER_SCROLL_GRACE_MS); };
    output.addEventListener('wheel', () => bumpUserScroll(USER_SCROLL_IDLE_MS), { passive: true });
    output.addEventListener('touchstart', hold, { passive: true });
    output.addEventListener('touchend', release, { passive: true });
    output.addEventListener('touchcancel', release, { passive: true });
    output.addEventListener('scroll', () => {
        // Our own writes are known by where they left the view, not by when: on a busy page the event can come long after
        if (Math.abs(output.scrollTop - autoScrollAt.top) < 1 && Math.abs(output.scrollLeft - autoScrollAt.left) < 1) return;
        // Momentum scrolls keep firing scroll events after the finger lifts; extend until they stop
        bumpUserScroll(userScrollHeld ? USER_SCROLL_IDLE_MS : USER_SCROLL_GRACE_MS);
    }, { passive: true });
}

// True while a recording (YouTube or an audio file) is what plays and moves the cursor, so the view follows it as it
// follows the synth (audio sync sets it)
let externalPlayback = false;
let externalPosition = null; // () => { tick, secondsTo(tick) } of the recording, for the page-turn countdown
export function setExternalPlayback(on, position = null) {
    externalPlayback = Boolean(on);
    externalPosition = externalPlayback ? position : null;
    if (externalPlayback) startTurnCount();
}
const playbackActive = () => synthPlayerState.isPlaying || externalPlayback;

/**
 * When playback starts the view goes to the cursor, even if the user scrolled away while paused (as the synth does).
 * `barIndex` is the bar the cursor is in, when the caller knows it.
 */
export function reanchorPlaybackScroll(tick, barIndex = null) {
    userScrollingUntil = 0;
    userScrollHeld = false;
    updateContinuousPlaybackScroll(tick, true, null, barIndex);
}

// Safe-area insets (notch, Dynamic Island) in px, read through a hidden probe whose padding uses env()
let safeAreaProbe = null;
function readSafeInsets() {
    try {
        if (!safeAreaProbe) {
            safeAreaProbe = document.createElement('div');
            safeAreaProbe.setAttribute('aria-hidden', 'true');
            safeAreaProbe.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;'
                + 'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
            document.body.appendChild(safeAreaProbe);
        }
        const cs = getComputedStyle(safeAreaProbe);
        return {
            top: parseFloat(cs.paddingTop) || 0,
            right: parseFloat(cs.paddingRight) || 0,
            bottom: parseFloat(cs.paddingBottom) || 0,
            left: parseFloat(cs.paddingLeft) || 0
        };
    } catch (_) {
        return { top: 0, right: 0, bottom: 0, left: 0 };
    }
}

// Vertical layout follows in pages: the cursor travels down the lines that fit, and when the
// cursor enters a line that does not fit the view makes one quick glide that puts it at the top (see src/utils/pagedScroll.js).
const scrollGlide = createGlide();
const reduceMotionMq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
let scrollGlideRaf = 0;

function startScrollGlide(output, to) {
    scrollGlide.start(output.scrollTop, to, performance.now());
    if (scrollGlideRaf) return;
    const frame = (now) => {
        scrollGlideRaf = 0;
        // The reader took over (wheel, touch, a drag of the scrollbar): the glide stops where it is
        if (performance.now() < userScrollingUntil) { scrollGlide.cancel(); return; }
        const v = scrollGlide.step(now);
        if (v == null) return;
        output.scrollTop = v;
        noteAutoScroll(output);
        if (scrollGlide.active) scrollGlideRaf = requestAnimationFrame(frame);
    };
    scrollGlideRaf = requestAnimationFrame(frame);
}

/** The part of the score view that can be read: below the top inset, above the dock and the fretboard. Null when empty. */
function measureScoreView(output) {
    const fretboardDock = document.getElementById('fretboardDock');
    const isFretboardOpen = document.body.classList.contains('fretboard-open') && fretboardDock && fretboardDock.style.display !== 'none';
    // iPhone Duo tabletop: the score has the top half to itself. The fretboard and the top bar are in the bottom half,
    // so neither covers any of the view, and the visible height is the score's own (#output ends at the crease).
    const tabletop = document.documentElement.classList.contains('duo-tabletop') && !document.body.classList.contains('reading-mode');
    const fretboardHeight = (isFretboardOpen && !tabletop) ? (fretboardDock.offsetHeight || 165) : 0;

    const viewportHeight = output.clientHeight;
    if (viewportHeight <= 0) return null;

    // Available visible height above the bottom dock
    const visibleViewportHeight = Math.max(100, viewportHeight - fretboardHeight);

    const outputRect = output.getBoundingClientRect();
    // Part of the view that lies under the top inset (Dynamic Island, status bar) is not usable for the cursor
    const safe = readSafeInsets();
    // On a phone the top bar overlays the score (the score scrolls under it), so it is part of the unusable strip too.
    // Without it a cursor could sit half hidden under the bar and never be scrolled back into view.
    const topBarEl = document.getElementById('topBar');
    // On a short landscape phone the top bar is a side rail that runs the whole height: it covers none of the score's top, and
    // counting its bottom edge (the screen's bottom) put the whole view "under the top" so no cursor ever counted as in view
    const topBarRect = (!tabletop && topBarEl && getComputedStyle(topBarEl).display !== 'none') ? topBarEl.getBoundingClientRect() : null;
    const topBarBottom = (topBarRect && topBarRect.height < window.innerHeight * 0.5) ? topBarRect.bottom : 0;
    const safeTop = Math.max(0, Math.max(safe.top, topBarBottom) - outputRect.top);
    // The page ends above the room the dock takes at the bottom of the score. With the fretboard open the padding is the
    // scroll tail that lifts the last line above it, and the fretboard is already off the height, so only the margin counts
    const padding = parseFloat(getComputedStyle(output).paddingBottom) || 0;
    const dockRoom = Math.min(padding, fretboardHeight ? 16 : visibleViewportHeight * 0.25);
    return {
        isFretboardOpen, tabletop, visibleViewportHeight, outputRect, safe, safeTop,
        topPadding: 12 + safeTop, usableBottom: visibleViewportHeight - dockRoom
    };
}

/**
 * How a staff system sits on the page. A system that fits a page turns the page when the cursor enters one that runs past
 * the bottom (`reachBottom` > `usableBottom`); a taller one keeps the old rule (it turns at 60% of the view). Read-ahead:
 * when the page has room for the system and the next one, the next one is always fully in view, so the page turns when the
 * cursor enters a system whose successor would not fit. Without that room only the system itself counts.
 */
function pageRules(output, view, sysList, sysIdx, { sysY, sysH, visualTop, visualBottom }) {
    const pagedLine = sysY > 0 && sysH <= (view.usableBottom - view.safeTop) * 0.8;
    const next = sysIdx >= 0 ? sysList[sysIdx + 1] : null;
    const v = next ? (next.realBounds || next.visualBounds) : null;
    const nextBottom = v ? (gpState.canvases[0]?.container?.offsetTop || 0) + v.y + v.h - output.scrollTop : null;
    const readAhead = pagedLine && nextBottom != null && (nextBottom - visualTop) <= (view.usableBottom - view.topPadding);
    return { pagedLine, reachBottom: readAhead ? nextBottom : visualBottom };
}

// --- The page-turn countdown ----------------------------------------------
// In the vertical layout, while something plays: 3, 2, 1 in the margin beside the line being played, before playback
// moves to a line that turns the page, down or back up (see src/utils/turnCount.js)
const MARK_MARGIN = 30; // px of margin the count needs beside a line
const MARK_HEIGHT = 36;
let turnTimer = 0;
let turnMark = null;
let turnScore = null; // { lookup, bars, timeline }

function startTurnCount() {
    if (!turnTimer) turnTimer = setInterval(updateTurnCount, 100);
}

function updateTurnCount() {
    if (!playbackActive()) {
        clearInterval(turnTimer);
        turnTimer = 0;
        turnMark?.show(0);
        return;
    }
    const turn = upcomingTurn();
    if (!turn) { turnMark?.show(0); return; }
    turnMark ||= createTurnMark('gp-turn-count');
    if (turnMark.el.parentElement !== turn.layer) turn.layer.appendChild(turnMark.el);
    turnMark.el.style.left = `${turn.x}px`;
    turnMark.el.style.top = `${turn.y}px`;
    turnMark.show(turn.count, turn.up);
}

/** The score position being heard, from the recording or the synth: `{ tick, secondsTo(tick) }`, or null. */
function heardPosition(timeline) {
    if (externalPlayback) return externalPosition?.() || null;
    const speed = currentApi.playbackSpeed || 1;
    const heardMs = tickToScoreMs(timeline, currentApi.tickPosition) - audioLatencyMs * speed;
    return { tick: scoreMsToTick(timeline, heardMs), secondsTo: (tick) => (tickToScoreMs(timeline, tick) - heardMs) / speed / 1000 };
}

function upcomingTurn() {
    if (!currentApi || !currentScore || currentApi.followDisabled || !getShowTurnCount()) return null;
    const output = document.getElementById('output');
    if (!output || document.getElementById('pageModeRadio')?.checked || output.classList.contains('gp-horizontal-mode')) return null;
    // The reader has the page, or it is turning now
    if (performance.now() < userScrollingUntil || scrollGlide.active) return null;
    const lookup = getMidiTickLookup(currentApi);
    const boundsLookup = currentApi.renderer?.boundsLookup;
    const container = gpState.canvases[0]?.container;
    const layer = container?.querySelector('.at-cursors');
    if (!lookup || !boundsLookup?.staffSystems?.length || !layer) return null;
    if (turnScore?.lookup !== lookup) {
        turnScore = { lookup, bars: buildBeatMap(lookup).bars, timeline: buildScoreTimeline(playedBarsFromLookup(lookup), currentScore.tempo) };
    }
    const { bars, timeline } = turnScore;
    const position = heardPosition(timeline);
    if (!position) return null;
    let at = -1;
    for (let i = 0; i < bars.length && bars[i].startTick <= position.tick; i++) at = i;
    if (at < 0) return null;

    let loop = null;
    if (synthPlayerState.loopEnabled) {
        const first = bars.findIndex((b) => b.barIndex === synthPlayerState.loopStartMeasure - 1);
        const last = bars.findIndex((b, i) => i >= first && b.barIndex === synthPlayerState.loopEndMeasure - 1);
        if (first >= 0 && last >= 0) loop = { first, last };
    }
    const lineOf = (barIndex) => findStaffSystemForBar(boundsLookup, barIndex);
    const next = nextLine(bars, at, lineOf, loop);
    const count = next ? countFor(position.secondsTo(next.atTick)) : 0;
    if (!count) return null;

    // Only now read the layout: would arriving on that line move the page? The same rules as the scroll itself
    const view = measureScoreView(output);
    if (!view) return null;
    const sysList = boundsLookup.staffSystems;
    const rulesFor = (system) => {
        const v = system.realBounds || system.visualBounds;
        const sysY = container.offsetTop + v.y;
        const place = { sysY, sysH: v.h, visualTop: sysY - output.scrollTop, visualBottom: sysY + v.h - output.scrollTop };
        return { ...place, ...pageRules(output, view, sysList, sysList.indexOf(system), place) };
    };
    const here = lineOf(bars[at].barIndex);
    // Playback has just reached a line that is still to be turned to: no count until the page is there
    const now = rulesFor(here);
    if (now.pagedLine && (now.visualTop < view.safeTop || now.reachBottom > view.usableBottom)) return null;
    const there = rulesFor(lineOf(next.barIndex));
    if (!there.pagedLine) return null;
    const up = there.visualTop < view.safeTop;
    const behindFretboard = view.isFretboardOpen && !view.tabletop && there.visualBottom > view.visibleViewportHeight - 16;
    if (!up && !behindFretboard && there.reachBottom <= view.usableBottom) return null;

    // In the margin, level with the top of the line being played; where the margin is too narrow (a phone) it would sit
    // on the clef, so it goes just above the start of the line
    const box = here.visualBounds || here.realBounds;
    const staff = staffGroupBounds(here.bars?.[0]) || box;
    const inMargin = box.x >= MARK_MARGIN;
    // A turned line sits close under the top of the view, so above it there may not be room: the mark stays in view
    const viewTop = output.scrollTop + view.safeTop - container.offsetTop;
    const y = Math.max(inMargin ? staff.y : staff.y - MARK_HEIGHT, viewTop + 2);
    return { count, up, layer, x: inMargin ? box.x - MARK_MARGIN : -6, y };
}

/**
 * Handle auto-scrolling with quick snap and read-ahead in Continuous Mode
 * Adjusts scrolling to consider the virtual fretboard dock so that current stave group is entirely visible
 */
export function updateContinuousPlaybackScroll(currentTick, force = false, targetBeat = null, barIndexHint = null, bringIntoView = false) {
    if (!currentApi || !currentScore || (!playbackActive() && !force)) return;
    // A MIDI file under a text or PDF tab plays through a hidden one-bar score; there is nothing on the page to follow
    if (currentApi.followDisabled) return;

    const pageModeRadio = document.getElementById('pageModeRadio');
    const isPageMode = pageModeRadio ? pageModeRadio.checked : false;
    if (isPageMode) return;

    const output = document.getElementById('output');
    if (!output) return;

    watchUserScroll(output);
    const nowMs = performance.now();
    if (!force && nowMs < userScrollingUntil) return;
    // In horizontal mode during active playback, the rAF cursor glide drives scrollLeft every vsync;
    // skip periodic layout reads/writes unless explicitly forced (seeks, mode switches, re-anchoring).
    if (!force && !bringIntoView && playbackActive() && output.classList.contains('gp-horizontal-mode')) return;
    // Position events arrive far more often than the view needs to move; the checks below read layout, which on a
    // dense score (and on iOS) is costly. Forced calls (seeks, play, clicks) always run.
    if (!force) {
        if (nowMs - lastScrollCheckAt < SCROLL_CHECK_MIN_MS) return;
        lastScrollCheckAt = nowMs;
    }

    const view = measureScoreView(output);
    if (!view) return;
    const { isFretboardOpen, tabletop, visibleViewportHeight, outputRect, safe, safeTop, usableBottom } = view;
    const TOP_PADDING = view.topPadding;

    // 1. Staff system bounds lookup from renderer
    const boundsLookup = currentApi.renderer?.boundsLookup;
    let targetStaffSystem = null;
    let sysY = 0;
    let sysH = 140;

    if (boundsLookup?.staffSystems?.length && currentScore?.masterBars?.length) {
        let activeMasterBarIndex = barIndexHint ?? targetBeat?.voice?.bar?.masterBar?.index ?? -1;
        if (activeMasterBarIndex === -1) {
            const lookup = getMidiTickLookup(currentApi);
            if (lookup && typeof lookup.eg === 'function') {
                try {
                    const entry = lookup.eg(currentTick);
                    if (entry?.masterBar?.index !== undefined) {
                        activeMasterBarIndex = entry.masterBar.index;
                    }
                } catch (_) {}
            }
        }
        if (activeMasterBarIndex === -1) {
            const masterBars = currentScore.masterBars;
            for (let i = 0; i < masterBars.length; i++) {
                const mb = masterBars[i];
                const barStart = mb.start;
                const barEnd = barStart + mb.calculateDuration();
                if (currentTick >= barStart && currentTick < barEnd) {
                    activeMasterBarIndex = i;
                    break;
                }
            }
            if (activeMasterBarIndex === -1 && masterBars.length > 0) {
                if (currentTick >= masterBars[masterBars.length - 1].start) {
                    activeMasterBarIndex = masterBars.length - 1;
                }
            }
        }
        if (activeMasterBarIndex >= 0) {
            targetStaffSystem = findStaffSystemForBar(boundsLookup, activeMasterBarIndex);
            if (targetStaffSystem) {
                const container = gpState.canvases[0]?.container;
                const containerTop = container ? container.offsetTop : 0;
                const sysRealY = targetStaffSystem.realBounds?.y ?? targetStaffSystem.visualBounds?.y ?? 0;
                sysH = targetStaffSystem.realBounds?.h ?? targetStaffSystem.visualBounds?.h ?? 140;
                sysY = containerTop + sysRealY;
            }
        }
    }

    // 2. Cursor element bounds if placed and visible
    const cursorEl = document.querySelector('.gp-reader-cursor') || document.querySelector('.at-cursor-beat') || document.querySelector('.at-cursor-bar');
    const cursorRect = (cursorEl && cursorEl.style.display !== 'none') ? cursorEl.getBoundingClientRect() : null;
    const hasValidCursor = cursorRect && cursorRect.height > 0;

    const cursorVisualTop = hasValidCursor ? (cursorRect.top - outputRect.top) : (sysY > 0 ? (sysY - output.scrollTop) : 0);
    const cursorVisualBottom = hasValidCursor ? (cursorRect.bottom - outputRect.top) : (cursorVisualTop + sysH);
    const cursorDocY = cursorVisualTop + output.scrollTop;

    const visualTop = (sysY > 0) ? (sysY - output.scrollTop) : cursorVisualTop;
    const visualBottom = visualTop + sysH;

    // 3. Occlusion and page checks
    const sysList = boundsLookup?.staffSystems;
    const sysIdx = (targetStaffSystem && sysList) ? sysList.indexOf(targetStaffSystem) : -1;
    const { pagedLine, reachBottom } = pageRules(output, view, sysList, sysIdx, { sysY, sysH, visualTop, visualBottom });
    const isAboveTop = visualTop < safeTop || (hasValidCursor && cursorVisualTop < safeTop);
    const isHidingBehindFretboard = isFretboardOpen && !tabletop && (Math.max(visualBottom, cursorVisualBottom) > (visibleViewportHeight - 16));
    // A seek (the ruler) brings the bar into view the way playback would, even while paused
    const isBelowThreshold = (playbackActive() || bringIntoView) && (pagedLine
        ? reachBottom > usableBottom
        : (visualTop > (visibleViewportHeight * 0.60) || (hasValidCursor && cursorVisualTop > (visibleViewportHeight * 0.60))));

    // Tabletop: the score is positioned by the cursor. Opening a song (or a seek) puts the cursor's system at the top of the
    // score half, so the title block and the page margin above the first system do not take the room.
    const tabletopSnap = tabletop && bringIntoView;
    if (isAboveTop || isHidingBehindFretboard || isBelowThreshold || tabletopSnap) {
        const maxScroll = output.scrollHeight - output.clientHeight;
        const isFirstSystem = boundsLookup?.staffSystems?.length && targetStaffSystem === boundsLookup.staffSystems[0];
        const anchorY = (sysY > 0) ? sysY : cursorDocY;
        let targetScrollTop = (!tabletop && (isFirstSystem || anchorY < 160 + safeTop))
            ? 0
            : Math.max(0, Math.min(maxScroll, anchorY - (tabletop ? 24 + safeTop : TOP_PADDING)));
        if (tabletop && isFirstSystem) {
            // The first system sits under the title block. Start at the title itself (the page margin above it is dead room in a
            // half-height view) as long as the system still fits below it; otherwise the cursor's system leads.
            const firstText = gpState.canvases[0]?.container?.querySelector('svg text');
            if (firstText) {
                const titleTop = firstText.getBoundingClientRect().top - outputRect.top + output.scrollTop;
                const fromTitle = Math.max(0, Math.min(maxScroll, titleTop - 10));
                if (sysY + sysH - fromTitle <= visibleViewportHeight - 8) targetScrollTop = fromTitle;
            }
        }
        if (Math.abs(output.scrollTop - targetScrollTop) > 5) {
            // Playback turning the page glides; a seek, a start, a mode switch or a far jump goes there at once
            const glideIt = pagedLine && playbackActive() && !force && !bringIntoView && !tabletopSnap
                && !isAboveTop && !(reduceMotionMq?.matches)
                && Math.abs(output.scrollTop - targetScrollTop) <= output.clientHeight * 1.2;
            if (glideIt) {
                if (!(scrollGlide.active && Math.abs(scrollGlide.to - targetScrollTop) <= 5)) startScrollGlide(output, targetScrollTop);
            } else {
                scrollGlide.cancel();
                output.scrollTop = targetScrollTop;
                noteAutoScroll(output);
            }
        }
    }

    // Horizontal layout: keep the cursor centered in the viewport as the score scrolls behind it
    if (hasValidCursor && output.scrollWidth > output.clientWidth + 1) {
        if (output.classList.contains('gp-horizontal-mode')) {
            const maxScrollLeft = Math.max(0, output.scrollWidth - output.clientWidth);
            const cursorCenterRel = (cursorRect.left + cursorRect.width / 2) - outputRect.left;
            const targetScrollLeft = Math.max(0, Math.min(maxScrollLeft, output.scrollLeft + cursorCenterRel - (output.clientWidth / 2)));
            if ((playbackActive() || bringIntoView) && Math.abs(output.scrollLeft - targetScrollLeft) >= 1) {
                output.scrollLeft = targetScrollLeft;
                noteAutoScroll(output);
            }
        } else {
            const minX = Math.max(outputRect.left, safe.left) + 12;
            const maxX = Math.min(outputRect.right, window.innerWidth - safe.right) - 12;
            let dx = 0;
            if (cursorRect.left < minX) dx = cursorRect.left - minX;
            else if (cursorRect.right > maxX) dx = cursorRect.right - maxX;
            if (dx) {
                output.scrollLeft += dx;
                noteAutoScroll(output);
            }
        }
    }
}

/**
 * After a seek that did not come from a click on the score (the bar ruler): show the cursor and scroll the score so
 * the bar's system is in view, the way following playback does.
 */
export function followSeekToBar(tick, barIndex) {
    // Audio sync moves the recording to match, whether it is playing or paused
    userSeekListeners.forEach((cb) => { try { cb(tick); } catch (e) { console.error('[Synth Player] seek listener error:', e); } });
    requestAnimationFrame(() => updateContinuousPlaybackScroll(tick, true, null, barIndex, true));
}

if (typeof window !== 'undefined') {
    window.__majesticUpdateContinuousPlaybackScroll = updateContinuousPlaybackScroll;
}

/**
 * Apply cursor position and active notes from a clicked beat before or during playback
 */
export function applyCursorPositionFromBeat(beat) {
    if (!beat || !currentApi) return;

    const pageModeRadio = document.getElementById('pageModeRadio');
    const isPageMode = pageModeRadio ? pageModeRadio.checked : false;

    const masterBar = beat.voice?.bar?.masterBar;

    // Calculate beat playback tick in the MIDI timeline (accounting for repeats)
    const beatTick = getPlaybackTickForBeat(beat, currentApi);
    if (interceptTransport('seekTick', { tick: beatTick })) return;

    // Set playback position
    currentApi.tickPosition = beatTick;
    synthPlayerState.currentTime = currentApi.timePosition || 0;
    userSeekListeners.forEach((cb) => { try { cb(beatTick); } catch (e) { console.error('[Synth Player] seek listener error:', e); } });


    // Position custom line reader cursor
    const boundsLookup = currentApi.renderer?.boundsLookup;
    let beatBounds = boundsLookup?.findBeat(beat);
    if (!beatBounds && boundsLookup?.staffSystems?.length && masterBar) {
        for (const sys of boundsLookup.staffSystems) {
            for (const mb of (sys.bars || [])) {
                if (mb.index === masterBar.index) {
                    for (const tb of (mb.bars || [])) {
                        if (tb.beats && tb.beats.length > 0) {
                            let closest = tb.beats[0];
                            let minDiff = Infinity;
                            for (const bb of tb.beats) {
                                const diff = Math.abs((bb.beat?.playbackStart ?? 0) - (beat.playbackStart ?? 0));
                                if (diff < minDiff) {
                                    minDiff = diff;
                                    closest = bb;
                                }
                            }
                            if (closest) {
                                beatBounds = closest;
                                break;
                            }
                        }
                    }
                    break;
                }
            }
            if (beatBounds) break;
        }
    }
    if (beatBounds) {
        const startBeatX = beatBounds.visualBounds?.x ?? beatBounds.realBounds?.x ?? 0;
        currentApi.customCursorHandler?.placeBeatCursor(null, beatBounds, startBeatX);
    }

    // Update fretboard notes visualizer
    fretboardController.showBeatsAtCursor(beat);

    // Update time display in top bar / panel
    updateSynthUI();

    // Adjust scrolling in continuous mode so stave group is entirely visible above fretboard
    if (!isPageMode) {
        updateContinuousPlaybackScroll(beatTick, true, beat);
    }
}

// Where the last scroll of our own left the view
const autoScrollAt = { top: -1, left: -1 };
/** Call right after writing a scroll position, so that its scroll event is not taken for the reader's. */
function noteAutoScroll(output) {
    autoScrollAt.top = output.scrollTop;
    autoScrollAt.left = output.scrollLeft;
}

function isHorizontalMode() {
    return Boolean(document.getElementById('output')?.classList.contains('gp-horizontal-mode'));
}

function syncHorizontalScrollToX(x) {
    const output = document.getElementById('output');
    const container = gpState.canvases[0]?.container;
    if (!output || !container || !output.classList.contains('gp-horizontal-mode')) return;
    if (output.scrollWidth <= output.clientWidth + 1) return;
    const maxScrollLeft = Math.max(0, output.scrollWidth - output.clientWidth);
    const targetScrollLeft = Math.max(0, Math.min(maxScrollLeft, container.offsetLeft + x - (output.clientWidth / 2)));
    if (Math.abs(output.scrollLeft - targetScrollLeft) >= 0.5) {
        output.scrollLeft = targetScrollLeft;
        noteAutoScroll(output);
    }
}

/**
 * Positions a reader cursor with a transform (centered on x) so moving it only needs the compositor, not a layout and
 * repaint of the score it sits over.
 */
function setCursorX(cursor, x) {
    cursor.style.transform = `translate3d(${x}px, 0, 0)`;
}

/**
 * The vertical extent of the staff group of one master bar: the union of its per-track bars' visual bounds
 * (top line of the first drawn staff to the bottom line of the last). Null when the bounds are not available.
 */
export function staffGroupBounds(masterBounds) {
    const bars = masterBounds?.bars;
    if (!bars?.length) return null;
    let top = Infinity;
    let bottom = -Infinity;
    for (const b of bars) {
        const v = b.visualBounds;
        if (!v || !(v.h > 0)) continue;
        top = Math.min(top, v.y);
        bottom = Math.max(bottom, v.y + v.h);
    }
    return bottom > top ? { y: top, h: bottom - top } : null;
}

/**
 * Create a custom cursor handler for AlphaTab in Scroll and Page Modes
 * - Suppresses the whole-measure highlight box
 * - Replaces the beat line with a Line Reader tool shape
 *   (vertically oriented stadium / pill outline with pointed V-shaped bottom)
 * - Restricts bounds to physical staff lines to prevent bleeding into adjacent systems
 * - Handles smooth transitions between measures and across multi-track scores in Page Mode
 */
export function createCustomCursorHandler(api) {
    let readerEl = null;
    let svgPathEl = null;
    let lastH = 0;
    let pageCursorsMayExist = true;
    let lastReaderTop = null;
    // While the synth plays, one frame loop moves the cursor along its line (see synthPath.js). It is never driven by
    // CSS transitions: WebKit restarts an accelerated one from a stale position each time it is retargeted.
    let synthPath = null;
    let synthFrame = 0;
    let straight = null; // used when there is no path for a beat: { from, to, at, ms }
    let target = null;   // the cursor being moved: { el, offset, scale, page }
    let drawnX = null;   // where the loop last drew it
    const synthPlaying = () => Boolean(synthPlayerState.isPlaying || api.playerState === 1);

    function stopSynthMotion() {
        if (synthFrame) cancelAnimationFrame(synthFrame);
        synthFrame = 0;
        straight = null;
        drawnX = null;
        synthPath?.stop();
    }

    function writeCursorX(d, x) {
        if (!d?.el.isConnected) return;
        d.el.style.transition = 'none';
        setCursorX(d.el, d.offset + x * d.scale);
        if (!d.page && playbackActive() && performance.now() >= userScrollingUntil) syncHorizontalScrollToX(x);
    }

    function synthX(now) {
        if (straight) return straight.from + (straight.to - straight.from) * Math.min(1, Math.max(0, (now - straight.at) / straight.ms));
        return synthPath?.x(now) ?? null;
    }

    function synthStep(now) {
        synthFrame = 0;
        if (!synthPlaying()) { stopSynthMotion(); return; }
        drawnX = synthX(now);
        if (drawnX !== null) writeCursorX(target, drawnX);
        synthFrame = requestAnimationFrame(synthStep);
    }

    /** AlphaTab started a beat: aim the loop at it and draw where the cursor is now. */
    function followSynthBeat(beat, startBeatX, endBeatX, lastsMs) {
        const now = performance.now();
        const lookup = getMidiTickLookup(api);
        if (lookup && synthPath?.lookup !== lookup) {
            synthPath?.destroy();
            synthPath = createSynthPath(api, lookup);
        }
        const starting = !synthFrame;
        const tick = api.tickPosition;
        const found = Boolean(lookup && beat) && synthPath.beat(beat, {
            tick, at: now, lastsMs, rate: api.playbackSpeed || 1,
            // Play can start inside a beat. With a latency the calls come late and the position has moved on
            resumeTick: starting && !audioLatencyMs ? tick : null
        });
        straight = found || !(lastsMs > 0) ? null : { from: startBeatX, to: endBeatX, at: now, ms: lastsMs };
        // Only the loop reads the clock, with the frames' own times; a cursor drawn anew meanwhile takes its last position
        writeCursorX(target, drawnX ?? startBeatX);
        if (starting) synthFrame = requestAnimationFrame(synthStep);
    }

    function getOrCreateReader() {
        const container = gpState.canvases[0]?.container;
        const wrapper = api?._cursorWrapper?.element || container?.querySelector('.at-cursors') || document.querySelector('.at-cursors') || container;
        if (!wrapper) return null;
        if (!readerEl || !wrapper.contains(readerEl)) {
            readerEl = wrapper.querySelector('.gp-reader-cursor');
            if (!readerEl) {
                readerEl = document.createElement('div');
                readerEl.className = 'gp-reader-cursor';
                readerEl.innerHTML = `<svg class="gp-reader-svg" width="${READER_CURSOR_WIDTH}" height="100" viewBox="0 0 ${READER_CURSOR_WIDTH} 100"><path class="gp-reader-path" fill="none" d="" /></svg>`;
                wrapper.appendChild(readerEl);
            }
            svgPathEl = readerEl.querySelector('.gp-reader-path');
        }
        return readerEl;
    }

    function updateReaderDimensions(h) {
        if (!readerEl || Math.abs(h - lastH) < 1) return;
        lastH = h;
        const svg = readerEl.querySelector('svg');
        if (svg) {
            svg.setAttribute('width', `${READER_CURSOR_WIDTH}`);
            svg.setAttribute('height', `${h}`);
            svg.setAttribute('viewBox', `0 0 ${READER_CURSOR_WIDTH} ${h}`);
        }
        if (!svgPathEl) svgPathEl = readerEl.querySelector('.gp-reader-path');
        if (svgPathEl) {
            svgPathEl.setAttribute('d', buildPillVPath(READER_CURSOR_WIDTH, h));
        }
    }

    function getPageCursorContext(beatBounds) {
        const masterBounds = beatBounds?.barBounds?.masterBarBounds;
        if (!masterBounds) return null;

        const sysBounds = masterBounds.staffSystemBounds?.realBounds 
                       || masterBounds.staffSystemBounds?.visualBounds;
        const sysY = sysBounds?.y ?? 0;

        const originalBlocks = gpState.canvases[0]?.container 
            ? Array.from(gpState.canvases[0].container.querySelectorAll('div.at-surface.at > div')) 
            : [];
        let matchedBlockIndex = -1;
        if (originalBlocks.length > 0) {
            let minDiff = Infinity;
            originalBlocks.forEach((b, bIdx) => {
                const bTop = parseFloat(b.style.top || '0');
                const diff = Math.abs(bTop - sysY);
                if (diff < minDiff) {
                    minDiff = diff;
                    matchedBlockIndex = bIdx;
                }
            });
        }
        if (matchedBlockIndex < 0) return null;

        // Auto-advance page if necessary
        if (gpState.pages && gpState.pages.length) {
            let targetPage = -1;
            for (let p = 0; p < gpState.pages.length; p++) {
                if (gpState.pages[p].some(b => b.dataset.blockIndex === String(matchedBlockIndex))) {
                    targetPage = p;
                    break;
                }
            }
            if (targetPage >= 0) {
                const pagesPerView = getPagesPerView(true);
                if (targetPage < gpState.currentPageIndex || targetPage >= gpState.currentPageIndex + pagesPerView) {
                    gpState.currentPageIndex = targetPage;
                    const output = document.getElementById('output');
                    const continuousModeRadio = document.getElementById('continuousModeRadio');
                    renderGPPage(output, true, continuousModeRadio);
                }
            }
        }

        const visibleBlock = document.querySelector(`.alphaTab-gp-content div[data-block-index="${matchedBlockIndex}"]`);
        if (!visibleBlock) return null;

        // Remove stale page cursors on other blocks
        document.querySelectorAll('.gp-page-cursor-bar, .gp-page-cursor-beat').forEach(el => {
            if (!visibleBlock.contains(el)) el.remove();
        });

        let cursorBeat = visibleBlock.querySelector('.gp-page-cursor-beat');
        if (!cursorBeat) {
            cursorBeat = document.createElement('div');
            cursorBeat.className = 'gp-page-cursor-beat gp-reader-cursor';
            visibleBlock.appendChild(cursorBeat);
            pageCursorsMayExist = true;
        }

        const svg = visibleBlock.querySelector('svg');
        const blockRect = visibleBlock.getBoundingClientRect();
        const svgRect = svg ? svg.getBoundingClientRect() : null;
        const svgLeftOffset = (svgRect && blockRect.width > 0) ? (svgRect.left - blockRect.left) : 0;
        const svgTopOffset = (svgRect && blockRect.height > 0) ? (svgRect.top - blockRect.top) : parseFloat(visibleBlock.style.paddingTop || '0');

        let staffTopY = visibleBlock._cachedStaffTopY;
        let staffHeight = visibleBlock._cachedStaffHeight;
        if (staffTopY === undefined && svg) {
            const staffElements = [];
            svg.querySelectorAll('rect, line, path').forEach(el => {
                try {
                    const b = el.getBBox ? el.getBBox() : null;
                    if (b && b.width > 50 && b.height <= 5) {
                        staffElements.push(b);
                    }
                } catch (e) {}
            });
            if (staffElements.length >= 2) {
                const minSvgY = Math.min(...staffElements.map(b => b.y));
                const maxSvgY = Math.max(...staffElements.map(b => b.y + b.height));
                staffTopY = svgTopOffset + minSvgY - 4;
                staffHeight = (maxSvgY - minSvgY) + 8;
            } else {
                staffTopY = null;
                staffHeight = null;
            }
            visibleBlock._cachedStaffTopY = staffTopY;
            visibleBlock._cachedStaffHeight = staffHeight;
        }

        const lineBounds = staffGroupBounds(masterBounds) || masterBounds.lineAlignedBounds || masterBounds.visualBounds;
        const sysRealY = sysBounds?.y ?? 0;
        const defaultBarY = svgTopOffset + ((lineBounds?.y ?? 0) - sysRealY);
        const barY = (staffTopY !== null && staffTopY !== undefined) ? staffTopY : defaultBarY;
        const barH = (staffHeight !== null && staffHeight !== undefined) ? staffHeight : (lineBounds?.h ?? 100);

        const topPadding = 15;
        const bottomPadding = 12;
        const cursorY = barY - topPadding;
        const cursorH = barH + topPadding + bottomPadding;

        let cursorSvg = cursorBeat.querySelector('svg');
        if (!cursorSvg) {
            cursorBeat.innerHTML = `<svg class="gp-reader-svg" width="${READER_CURSOR_WIDTH}" height="${cursorH}" viewBox="0 0 ${READER_CURSOR_WIDTH} ${cursorH}"><path class="gp-reader-path" fill="none" d="" /></svg>`;
            cursorSvg = cursorBeat.querySelector('svg');
        }
        const path = cursorBeat.querySelector('.gp-reader-path');
        if (path && (!cursorBeat._lastH || Math.abs(cursorBeat._lastH - cursorH) >= 1)) {
            cursorBeat._lastH = cursorH;
            cursorSvg.setAttribute('width', `${READER_CURSOR_WIDTH}`);
            cursorSvg.setAttribute('height', `${cursorH}`);
            cursorSvg.setAttribute('viewBox', `0 0 ${READER_CURSOR_WIDTH} ${cursorH}`);
            path.setAttribute('d', buildPillVPath(READER_CURSOR_WIDTH, cursorH));
        }

        cursorBeat.style.top = `${cursorY}px`;
        cursorBeat.style.width = `${READER_CURSOR_WIDTH}px`;
        cursorBeat.style.height = `${cursorH}px`;
        cursorBeat.style.display = 'block';

        const scaleX = (svgRect && svg?.viewBox?.baseVal?.width > 0)
            ? (svgRect.width / svg.viewBox.baseVal.width)
            : 1;

        return { cursorBeat, svgLeftOffset, scaleX };
    }

    return {
        onAttach(cursors) {
            getOrCreateReader();
        },
        onDetach(cursors) {
            stopSynthMotion();
            synthPath?.destroy();
            synthPath = null;
            if (readerEl) {
                readerEl.remove();
                readerEl = null;
            }
            document.querySelectorAll('.gp-page-cursor-bar, .gp-page-cursor-beat').forEach(el => el.remove());
        },
        reset() {
            stopSynthMotion();
            if (readerEl) {
                readerEl.style.display = 'none';
            }
            document.querySelectorAll('.gp-page-cursor-bar, .gp-page-cursor-beat').forEach(el => el.remove());
        },
        placeBarCursor(barCursor, beatBounds) {
            // Measure highlight box is removed in favor of the line reader tool
            if (barCursor) {
                barCursor.setBounds(0, 0, 0, 0);
            }
        },
        /** True while a recording plays: audio sync draws the cursor every frame, and AlphaTab's placing is ignored. */
        externallyDriven: false,
        /** The cursor last placed, and how score x maps into it: `{ el, offset, scale }`. */
        drawn: null,
        /** Moves the placed cursor to score x on its line, without placing it again (audio sync, once a frame). */
        moveCursorX(x) {
            const d = this.drawn;
            if (!d?.el.isConnected) return;
            if (synthFrame) stopSynthMotion();
            writeCursorX(d, x);
        },
        /** Called once, after the next time AlphaTab places the cursor (audio sync waits for that before gliding). */
        afterNextPlace: null,
        placeBeatCursor(beatCursor, beatBounds, startBeatX) {
            if (!this.externallyDriven) this.placeBeatCursorNow(beatCursor, beatBounds, startBeatX);
            const waiting = this.afterNextPlace;
            if (waiting) {
                this.afterNextPlace = null;
                waiting();
            }
        },
        placeBeatCursorNow(beatCursor, beatBounds, startBeatX) {
            // While a recording plays, the fretboard follows its position itself (all tracks, not only the drawn top staff)
            if (beatBounds?.beat && !synthPlayerState.isPlaying && !externalPlayback) {
                fretboardController.showBeatsAtCursor(beatBounds.beat);
            }

            const pageModeRadio = document.getElementById('pageModeRadio');
            const isPageMode = pageModeRadio ? pageModeRadio.checked : false;

            this.drawn = null;
            if (isPageMode) {
                if (readerEl) readerEl.style.display = 'none';
                const ctx = getPageCursorContext(beatBounds);
                if (ctx) {
                    this.drawn = { el: ctx.cursorBeat, offset: ctx.svgLeftOffset, scale: ctx.scaleX, page: true };
                    const posX = ctx.svgLeftOffset + (startBeatX * ctx.scaleX);
                    ctx.cursorBeat.style.transition = 'none';
                    setCursorX(ctx.cursorBeat, posX);
                }
                return;
            }

            // Sweeping the whole document every beat scales with the number of score elements; only needed after page mode
            if (pageCursorsMayExist) {
                document.querySelectorAll('.gp-page-cursor-bar, .gp-page-cursor-beat').forEach(el => el.remove());
                pageCursorsMayExist = false;
            }

            const masterBounds = beatBounds?.barBounds?.masterBarBounds;
            // The staff group: every drawn track's bar in this system, from the top staff line to the bottom one.
            // AlphaTab's lineAlignedBounds is not that (on some scores it is 22 to 40 px tall and sits low, which left
            // the cursor short, worst on the first system), so it is only the fallback.
            const lineBounds = staffGroupBounds(masterBounds)
                || masterBounds?.lineAlignedBounds
                || masterBounds?.visualBounds
                || beatBounds?.barBounds?.visualBounds;

            if (lineBounds) {
                const topPadding = 15;
                const bottomPadding = 12;
                let cursorY = lineBounds.y - topPadding;
                let cursorH = lineBounds.h + topPadding + bottomPadding;

                // Safety guard: clamp to staff system bounds to prevent bleeding into next system
                const sysBounds = masterBounds?.staffSystemBounds?.visualBounds 
                               || masterBounds?.staffSystemBounds?.realBounds;
                if (sysBounds && sysBounds.h > 0) {
                    const maxBottom = sysBounds.y + sysBounds.h;
                    if (cursorY + cursorH > maxBottom) {
                        cursorH = Math.max(30, maxBottom - cursorY);
                    }
                }

                const reader = getOrCreateReader();
                const horiz = isHorizontalMode();
                if (reader) {
                    this.drawn = { el: reader, offset: 0, scale: 1 };
                    updateReaderDimensions(cursorH);
                    const moved = lastReaderTop !== cursorY || reader.style.display !== 'block' || reader.style.height !== `${cursorH}px`;
                    reader.style.top = `${cursorY}px`;
                    reader.style.height = `${cursorH}px`;
                    reader.style.display = 'block';
                    lastReaderTop = cursorY;
                    // While the synth plays, the frame loop says where on its line the cursor is, not the beat's start.
                    // On another line the old path no longer applies: it waits for the new beat (transitionBeatCursor)
                    if (!synthPlaying()) stopSynthMotion();
                    else if (moved) { straight = null; drawnX = null; synthPath?.stop(); }
                    const along = synthFrame ? drawnX : null;
                    reader.style.transition = 'none';
                    // In horizontal layout the loop also scrolls, so during playback it alone moves the cursor
                    if (along !== null) writeCursorX(this.drawn, along);
                    else if (!horiz || !playbackActive()) setCursorX(reader, startBeatX);
                    // Forcing layout is costly on a dense score; only needed when the cursor jumps to another line or appears
                    if (moved) void reader.offsetWidth;
                }

                if (beatCursor) {
                    beatCursor.transitionToX(0, startBeatX);
                    beatCursor.setBounds(startBeatX, cursorY, 1, cursorH);
                }
            }
        },
        transitionBeatCursor(beatCursor, beatBounds, startBeatX, nextBeatX, duration, cursorMode) {
            const pageModeRadio = document.getElementById('pageModeRadio');
            const isPageMode = pageModeRadio ? pageModeRadio.checked : false;

            const factor = (cursorMode === alphaTab.midi?.MidiTickLookupFindBeatResultCursorMode?.ToNextBext) ? 2 : 1;
            const lastsMs = duration * factor;
            const targetX = startBeatX + (nextBeatX - startBeatX) * factor;

            if (isPageMode) {
                if (readerEl) readerEl.style.display = 'none';
                const ctx = getPageCursorContext(beatBounds);
                target = ctx ? { el: ctx.cursorBeat, offset: ctx.svgLeftOffset, scale: ctx.scaleX, page: true } : null;
            } else {
                const reader = getOrCreateReader();
                target = reader ? { el: reader, offset: 0, scale: 1, page: false } : null;
            }
            if (target) followSynthBeat(beatBounds?.beat, startBeatX, targetX, lastsMs);

            if (beatCursor && !isPageMode) beatCursor.transitionToX(lastsMs, targetX);
        }
    };
}

/**
 * Attach AlphaTab API to the synth player
 */
function applyPlayerState(api, state) {
    synthPlayerState.isPlaying = (state === 1);
    syncClickTimer();
    if (state !== 1) flushDeferredVisuals();
    if (state === 1) {
        startTurnCount();
        synthPlayerState.hasPlayed = true;
        // The file's embedded audio is an Original source: playing it leaves Original selected
        setActiveAudioMode(synthPlayerState.audioSyncEnabled ? 'real' : 'synth');
        showPlaying('synth');
        // Starting playback re-anchors the view on the cursor, even if the user scrolled away while paused
        userScrollingUntil = 0;
        userScrollHeld = false;
        updateContinuousPlaybackScroll(api.tickPosition, true);
    } else {
        showPaused('synth');
    }
    updateSynthUI();
    pushLockScreenPosition(true);
    emitTransportEvent('state', { playing: state === 1, timeMs: toSongMs(api.timePosition) });
}

// Resume playback after the app returns from the background (iOS suspends/interrupts audio)
let resumeAfterBackground = false;

document.addEventListener('visibilitychange', async () => {
    if (document.hidden) {
        resumeAfterBackground = Boolean(synthPlayerState.isPlaying);
        return;
    }
    // iOS may have closed the synth's AudioContext while the app was away: it can never run again, so reopen the
    // song now (the player is ready before Play is pressed) and carry on if it was playing
    if (currentApi && !synthPlayerState.audioSyncEnabled && isSynthContextDead()) {
        const resume = resumeAfterBackground;
        resumeAfterBackground = false;
        rebuildDeadSynth('closed while away', { resume });
        return;
    }
    if (!resumeAfterBackground) {
        // Idle on return: get the context running now so the next Play press is not the first to find it dead
        if (currentApi) recoverAudioContexts().catch(() => {});
        return;
    }
    resumeAfterBackground = false;
    if (!currentApi) return;

    configureAudioSession();
    await resumeTrackedAudioContexts();
    // Give AlphaTab a moment to publish any state change caused by the interruption
    await new Promise(resolve => setTimeout(resolve, 250));
    if (!currentApi) return;

    if (synthPlayerState.isPlaying && areTrackedAudioContextsRunning()) return;
    if (synthPlayerState.isPlaying) {
        // AlphaTab thinks it is playing but the audio output died: restart it
        try { currentApi.pause(); } catch (_) {}
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    playPauseSynthLocal(true);
});

/**
 * @param {object} api the AlphaTab API
 * @param {{ clicks?: Array<{ ms: number, accent: boolean }> }} [opts] `clicks`: the metronome clicks of a MIDI file (song ms
 *   at 1x); a score builds its own from the tick lookup.
 */
function applyPracticeDefaults() {
    const metro = initialMetronomeState(fileClicks ? null : currentScore);
    synthPlayerState.metronomeEnabled = metro.metronomeEnabled;
    synthPlayerState.metronomeWithoutDrums = metro.metronomeWithoutDrums;
    const countIn = initialCountInState();
    synthPlayerState.countInMode = countIn.countInMode;
    synthPlayerState.countInEnabled = countIn.countInEnabled;
}

export function attachAlphaTabApi(api, opts = {}) {
    cancelPendingClicks();
    cancelCountIn();
    clearPendingSeekTimer();
    savedPositionBar = 0;
    lastPositionSaveAt = 0;
    noted = { bar: 0, total: 0 };
    fileClicks = opts.clicks || null;
    silentSynth = Boolean(opts.silent);
    clickCache = null;
    currentApi = api;
    currentScore = opts.virtualScore || api.virtualScore || api.score;
    midiChannels = Array.isArray(opts.channels) && opts.channels.length > 1 ? opts.channels : null;
    clearTimeout(panReloadTimer);
    mixerState = new Map();
    if (jamHostMixer) localMixerBackup = new Map();
    emitMixerChange();

    try {
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.has('sections') && api.score?.masterBars?.length) {
            const SECS = [['Intro', 1], ['Verse', 9], ['Chorus', 25], ['Solo', 41], ['Verse 2', 57], ['Outro', 89]];
            SECS.forEach(([name, bar]) => {
                if (api.score.masterBars[bar - 1]) api.score.masterBars[bar - 1].section = { text: name };
            });
        }
    } catch (_) {}

    if (!api.customCursorHandler) {
        api.customCursorHandler = createCustomCursorHandler(api);
    }
    const handler = api.customCursorHandler;
    if (handler && !handler._deferredVisual) {
        handler._deferredVisual = true;
        for (const name of ['placeBeatCursor', 'transitionBeatCursor']) {
            const orig = handler[name].bind(handler);
            handler[name] = (...args) => deferVisual(() => orig(...args));
        }
    }

    if (api?.player) {
        if (api.player.context) registerAudioContext(api.player.context);
        if (api.player._audioContext) registerAudioContext(api.player._audioContext);
        if (api.player.synth?.context) registerAudioContext(api.player.synth.context);
    }

    try {
        api.masterVolume = effectiveVolume();
    } catch (_) {}

    synthPlayerState.loopEnabled = false;
    synthPlayerState.loopStartMeasure = 1;
    synthPlayerState.loopEndMeasure = Math.max(1, currentScore?.masterBars?.length || 1);
    applyLoopSettings();

    // Practice settings belong to the song being practised: every song opens at the defaults
    synthPlayerState.playbackSpeed = 1.0;
    applyPracticeDefaults();
    try { api.playbackSpeed = 1.0; } catch (_) {}
    syncClickTimer();

    synthPlayerState.isPlaying = false;
    synthPlayerState.hasPlayed = false;
    synthPlayerState.currentTime = 0;
    synthPlayerState.endTime = 0;
    synthPlayerState.isReady = false;
    synthPlayerState.soundFontLoaded = false;
    warmedUp = false;

    // Update song title in panel
    const titleEl = document.getElementById('synthPanelTitle');
    if (titleEl && api.score) {
        const title = api.score.title || 'Instrument Playback';
        const artist = api.score.artist ? ` - ${api.score.artist}` : '';
        titleEl.textContent = `${title}${artist}`;
    }

    // Check if player or soundfont is already loaded
    if (api.isSoundFontLoaded || api.player?.isSoundFontLoaded) {
        synthPlayerState.soundFontLoaded = true;
    }
    if (api.isReadyForPlayback || api.isReady || api.player?.isReadyForPlayback) {
        synthPlayerState.isReady = true;
    }

    const hasAudioSync = Boolean(currentScore?.backingTrack?.rawAudioFile);
    synthPlayerState.audioSyncAvailable = hasAudioSync;
    window.dispatchEvent(new CustomEvent('majestictab:embedded-audio'));
    synthPlayerState.audioSyncEnabled = hasAudioSync && (
        api.settings?.player?.playerMode === alphaTab.PlayerMode.EnabledBackingTrack ||
        api.settings?.player?.playerMode === alphaTab.PlayerMode.EnabledAutomatic
    );

    if (!synthPlayerState.audioSyncEnabled) {
        applySynthTrackMode();
        if (!restoreSongMix() && !opts.virtualScore) applyDefaultPart();
    }

    let fretClock = null; // { lookup, timeline }
    fretboardController.playbackContext = () => {
        const lookup = getMidiTickLookup(api);
        if (lookup && fretClock?.lookup !== lookup) {
            fretClock = { lookup, timeline: buildScoreTimeline(playedBarsFromLookup(lookup), api.score?.tempo) };
        }
        const heard = lookup && playbackActive() ? heardPosition(fretClock.timeline) : null;
        const speed = currentSpeedFactor();
        const timeline = lookup && fretClock.timeline;
        return {
            lookup,
            loop: synthPlayerState.loopEnabled
                ? { startBar: synthPlayerState.loopStartMeasure, endBar: synthPlayerState.loopEndMeasure }
                : null,
            secondsTo: heard?.secondsTo || null,
            tick: heard?.tick ?? null, // where playback is heard, while it plays
            speed,
            seconds: lookup ? (tick) => tickToScoreMs(timeline, tick) / 1000 / speed : null
        };
    };
    fretboardController.attachAlphaTabApi(api);

    // SoundFont Loaded Event
    api.soundFontLoaded.on(() => {
        console.log('[Synth Player] SoundFont loaded successfully');
        synthPlayerState.soundFontLoaded = true;
        updateSynthUI();
    });

    // SoundFont Load Failed Event
    api.soundFontLoadFailed?.on((err) => {
        console.error('[Synth Player] SoundFont load failed:', err);
        synthPlayerState.soundFontLoaded = false;
        synthPlayerState.isReady = false;
        updateSynthUI();
    });

    // Player Ready Event
    api.playerReady.on(() => {
        console.log('[Synth Player] Audio player is ready');
        guardSynthOutput(api.player?.output); // before the warm-up, which pauses soon after it plays
        endSynthContextCapture(); // the contexts opened so far are the synth's; later ones (metronome, previews) are not
        synthPlayerState.isReady = true;
        // Apply existing preferences
        api.playbackSpeed = synthPlayerState.playbackSpeed;
        try { api.masterVolume = effectiveVolume(); } catch (_) {}
        // The clicks are ours (see clickTick), so AlphaTab's own metronome and count-in stay silent
        api.metronomeVolume = 0;
        api.countInVolume = 0;
        if (!synthPlayerState.audioSyncEnabled) {
            applySynthTrackMode();
        }
        updateSynthUI();
    });

    if (api.playerReadyForPlayback) {
        api.playerReadyForPlayback.on(() => {
            synthPlayerState.isReady = true;
            synthPlayerState.soundFontLoaded = true;
            updateSynthUI();
            emitTransportEvent('ready');
            if (!warmingUp) applyPendingResumeBar();
        });
    }

    // Player State Changed (0: Stopped, 1: Playing, 2: Paused)
    api.playerStateChanged.on((args) => {
        if (warmingUp) return;
        // Pausing a MIDI file (midiSynth.js) makes AlphaTab's player jump back to 0; a score keeps its place. Seek back
        // to where it was, unless it had played to the end.
        const resumeAt = api.keepPositionOnPause && args.state !== 1 ? synthPlayerState.currentTime : 0;
        const atEnd = synthPlayerState.endTime > 0 && resumeAt >= synthPlayerState.endTime - 250;
        applyPlayerState(api, args.state);
        if (resumeAt > 0 && !atEnd) {
            try { api.timePosition = resumeAt; synthPlayerState.currentTime = resumeAt; updateSynthUI(); } catch (_) {}
        }
    });

    // Multi-track active beats synchronization for fretboard visualizer
    if (api.activeBeatsChanged) {
        api.activeBeatsChanged.on((args) => {
            if (warmingUp) return;
            if (args?.activeBeats) {
                const active = args.activeBeats;
                deferVisual(() => fretboardController.onActiveBeatsChanged(active));
            }
        });
    }

    api.playedBeatChanged.on((beat) => {
        if (warmingUp) return;
        playedBeatState.beat = beat;
        if (!api.activeBeatsChanged) {
            deferVisual(() => fretboardController.onBeatChanged(beat));
        }
    });

    if (api.beatMouseDown) {
        api.beatMouseDown.on((beat) => {
            const pageModeRadio = document.getElementById('pageModeRadio');
            const isPageMode = pageModeRadio ? pageModeRadio.checked : false;
            if (isPageMode) {
                // Phone page mode rule: the whole area turns pages; no tap moves a bar
                if (isPhoneReader()) return;
                if (beat && !scoreClickOverride) {
                    window.__lastBeatClickTime = Date.now();
                    applyCursorPositionFromBeat(beat);
                }
            } else {
                // In scroll (continuous) mode, let the click listener handle cursor placement
                // to prevent mousedown/click races, unwanted scroll jumps during mousedown,
                // and accidental seeks while dragging/swiping to scroll.
                if (beat) {
                    fretboardController.showBeatsAtCursor(beat);
                }
            }
        });
    }

    // Player Position Changed
    api.playerPositionChanged.on((args) => {
        if (warmingUp) return;
        synthPlayerState.currentTime = args.currentTime;
        lastPositionSongMs = toSongMs(args.currentTime);
        lastPositionEventAt = performance.now();
        synthPlayerState.endTime = args.endTime;

        if (synthPlayerState.loopEnabled && synthPlayerState.isPlaying && currentScore?.masterBars?.length) {
            const firstBar = currentScore.masterBars[synthPlayerState.loopStartMeasure - 1];
            const lastBar = currentScore.masterBars[synthPlayerState.loopEndMeasure - 1];
            if (firstBar && lastBar) {
                if (typeof firstBar.startMs === 'number' && typeof lastBar.endMs === 'number') {
                    const curSongMs = toSongMs(args.currentTime);
                    if (curSongMs >= lastBar.endMs - 20) {
                        const targetMs = firstBar.startMs / currentSpeedFactor();
                        currentApi.timePosition = targetMs;
                        synthPlayerState.currentTime = targetMs;
                    }
                } else {
                    const loopEndTick = lastBar.start + lastBar.calculateDuration();
                    if (args.currentTick >= loopEndTick) {
                        currentApi.tickPosition = firstBar.start;
                    }
                }
            }
        }

        updateTimeDisplay();
        pushLockScreenPosition();
        const posTick = args.currentTick;
        deferVisual(() => updateContinuousPlaybackScroll(posTick));
        emitTransportEvent('position', {
            timeMs: toSongMs(args.currentTime),
            tick: args.currentTick,
            endMs: toSongMs(args.endTime),
            playing: synthPlayerState.isPlaying
        });
    });

    // Show Synth Player UI
    showSynthPlayer();
    updateSynthUI();
    emitTransportEvent('attached');
}

/**
 * Clear visual playback highlight and reset hasPlayed state
 */
export function clearSynthHighlights() {
    synthPlayerState.hasPlayed = false;
    playedBeatState.beat = null;
    playedBeatState.shownBeat = null;
    document.querySelectorAll('.gp-page-cursor-bar, .gp-page-cursor-beat').forEach(el => el.remove());
    if (currentApi?.customCursorHandler?.reset) {
        currentApi.customCursorHandler.reset();
    } else {
        document.querySelectorAll('.gp-reader-cursor').forEach(el => { el.style.display = 'none'; });
    }
    fretboardController.clearActiveNotes();
}

/**
 * Detach AlphaTab API and hide player
 */
/** Re-layer the enabled SoundFonts onto the loaded song; playback resumes from the same spot if it was playing. */
export async function reloadSynthSoundFonts() {
    const api = currentApi;
    if (!api) return;
    const wasPlaying = synthPlayerState.isPlaying;
    const tick = api.tickPosition;
    try { api.pause(); } catch (_) {}
    const loaded = new Promise(resolve => {
        const off = api.soundFontLoaded.on(() => { off?.(); resolve(); });
        api.soundFontLoadFailed?.on(() => resolve());
        setTimeout(resolve, 15000);
    });
    await applySoundFontsToApi(api);
    await loaded;
    if (api !== currentApi) return;
    // The synth restarts its sound bank on load; regenerating the MIDI re-feeds it, otherwise the transport
    // runs silently until a manual pause/resume.
    const restore = () => {
        if (currentApi !== api) return;
        applyMixerToApi();
        try { api.tickPosition = tick; } catch (_) {}
        if (wasPlaying) api.play();
    };
    // Not midiLoaded.on: with a MIDI already loaded, AlphaTab 1.8.4 recurses forever in its loadedMidiInfo getter.
    api.loadMidiForScore();
    setTimeout(restore, 400);
}

let keepPlayerOnReset = false;
/** While true, a view reset (gpState.reset) leaves the current player alone: a MIDI file keeps playing through a re-layout. */
export function setKeepPlayerOnReset(on) { keepPlayerOnReset = !!on; }
export function playerKeptOnReset() { return keepPlayerOnReset; }

export function detachAlphaTabApi() {
    clearPendingSeekTimer();
    savedPositionBar = 0;
    lastPositionSaveAt = 0;
    noted = { bar: 0, total: 0 };
    releaseMediaEntry();
    forgetSynthContexts();
    cancelCountIn();
    stopClickTimer();
    fileClicks = null;
    silentSynth = false;
    midiChannels = null;
    clickCache = null;
    warmingUp = false;
    warmUpPaused = false;
    warmedUp = false;
    jamPrevViewTracks = null;
    emitTransportEvent('detached');
    if (currentApi) {
        try {
            currentApi.stop();
        } catch (e) {
            // ignore
        }
        // stop() alone leaves the synth worker and AudioContext alive; they pile up across songs
        // and the next song's player can stall waiting on them.
        try {
            currentApi.destroy();
        } catch (e) {
            // ignore
        }
        if (window.gpApi === currentApi) window.gpApi = null;
    }
    currentApi = null;
    currentScore = null;
    systemByBarLookup = systemByBar = turnScore = null; // they lead to every note of the score
    synthPlayerState.isPlaying = false;
    synthPlayerState.isReady = false;
    synthPlayerState.soundFontLoaded = false;
    warmedUp = false;
    synthPlayerState.audioSyncAvailable = false;
    synthPlayerState.audioSyncEnabled = false;
    window.dispatchEvent(new CustomEvent('majestictab:embedded-audio'));
    synthPlayerState.currentTime = 0;
    synthPlayerState.endTime = 0;
    applyPracticeDefaults();
    updateSynthUI();

    clearSynthHighlights();
    fretboardController.onScoreClosed();
    // A text or PDF tab keeps the panel: it holds the link a MIDI file action, and a re-layout of the page (opening the sheet
    // narrows it) detaches and reattaches the player under it
    if (!document.body.classList.contains('midi-synth-none') && !document.body.classList.contains('midi-synth-source')) toggleSynthPanel(false);
    hideSynthPlayer();
    updateSynthUI();
}

/**
 * Toggle play / pause
 */
export function playPauseSynth() {
    if (!currentApi) return;
    if (interceptTransport('playPause', { playing: synthPlayerState.isPlaying })) return;
    playPauseSynthLocal();
}

function playPauseSynthLocal(forcePlay = false) {
    if (!currentApi) return;
    if (activeCountInCancel) { cancelCountIn(); return; } // a second press during the count-in cancels it
    if (warmingUp) {
        // The post-load warm-up is already running the synth muted; make it the real start. If it has already paused
        // the synth, there is nothing running to take over: restore the volume and start normally below.
        const wasPaused = warmUpPaused;
        warmingUp = false;
        warmUpPaused = false;
        try { currentApi.masterVolume = effectiveVolume(); } catch (_) {}
        if (!wasPaused) {
            try {
                applyPlayerState(currentApi, 1);
            } catch (e) {
                console.error('[Synth Player] Warm-up takeover error:', e);
            }
            return;
        }
    }
    try {
        applyLoopSettings();
        if (!synthPlayerState.isPlaying) {
            showPlaying('synth');
        }
        if (!synthPlayerState.isPlaying && synthPlayerState.loopEnabled) {
            if (!isWithinLoopRange()) {
                seekToLoopStart();
            }
        }
        // Jam starts must not toggle: a pause issued moments earlier may not have reached the
        // synth worker yet, and playPause() would then pause instead of play.
        const wasPlaying = synthPlayerState.isPlaying;
        if (!wasPlaying && !synthPlayerState.audioSyncEnabled && isSynthContextDead()) {
            rebuildDeadSynth('closed at Play', { resume: true });
            return;
        }
        if (!wasPlaying && !synthPlayerState.audioSyncEnabled && !areTrackedAudioContextsRunning()) {
            // Back from the background the context is suspended/interrupted (or closed): wait for it before
            // starting, or AlphaTab plays into a dead output and Play seems to do nothing.
            const api = currentApi;
            recoverAudioContexts(600).then(() => {
                if (api !== currentApi || synthPlayerState.isPlaying) return;
                if (!forcePlay && synthPlayerState.countInEnabled && startCountIn()) return;
                api.play();
                verifySynthAudioAfterPlay(api);
            }).catch((e) => console.error('[Synth Player] Play after recover error:', e));
            return;
        }
        if (!wasPlaying && !forcePlay && synthPlayerState.countInEnabled && startCountIn()) return;
        if (forcePlay) currentApi.play();
        else currentApi.playPause();
        if (!wasPlaying) verifySynthAudioAfterPlay(currentApi);
    } catch (e) {
        console.error('[Synth Player] Play/Pause error:', e);
    }
}

// ---- A dead synth: noticed when it happens, not when Play is pressed ----
// iOS can close the synth's AudioContext (long in the background, memory pressure). A closed context never runs again,
// so resuming or reloading SoundFonts into it changes nothing: the song is reopened, which builds a new player.
let lastSynthRebuild = 0;
let synthRebuildTimes = [];

function rebuildDeadSynth(reason, { resume = false } = {}) {
    const api = currentApi;
    if (!api) return;
    const now = Date.now();
    // One attempt at a time, and not in a loop if the new context dies as well
    // Automatic rebuilds (nobody pressed Play) stop after two in five minutes: a new context that closes at once would
    // otherwise reopen the song again and again. A Play press is a gesture and always gets its attempt.
    const byPlay = reason === 'closed at Play';
    synthRebuildTimes = synthRebuildTimes.filter((t) => now - t < 300000);
    if (now - lastSynthRebuild < 3000) return;
    if ((!byPlay && synthRebuildTimes.length >= 2) || synthRebuildTimes.length >= 6) {
        // Out of automatic attempts: say so, and let the user try again, instead of leaving a dead player
        if (!document.hidden) {
            showToast('Audio stopped responding.', 'warning', 0, 'synth-reset', {
                label: 'Reopen',
                onClick: () => reopenSynth(api, 'reopened by user', resume)
            });
        }
        return;
    }
    reopenSynth(api, reason, resume);
}

function reopenSynth(api, reason, resume) {
    if (api !== currentApi) return;
    lastSynthRebuild = Date.now();
    synthRebuildTimes.push(lastSynthRebuild);
    const tick = api.tickPosition;
    const wasPlaying = resume || synthPlayerState.isPlaying;
    console.warn(`[Synth Player] Synth audio is dead (${reason}); reopening the song`);
    synthPlayerState.isPlaying = false;
    // The dead contexts must not count against the new player (a stale closed one would make every new context look dead)
    forgetSynthContexts();
    window.dispatchEvent(new CustomEvent('majestictab:synth-dead', { detail: { reason } }));
    resumeOnNewPlayer(api, tick, wasPlaying, reason);
}

async function resumeOnNewPlayer(oldApi, tick, wasPlaying, reason = '') {
    const start = performance.now();
    while (performance.now() - start < 20000) {
        await new Promise((r) => setTimeout(r, 100));
        // The SoundFont loads after the player reports ready; the muted warm-up that follows puts the position back to 0
        if (currentApi && currentApi !== oldApi && currentApi.isReadyForPlayback && !warmingUp) break;
    }
    const api = currentApi;
    if (!api || api === oldApi || !api.isReadyForPlayback) return;
    try { api.tickPosition = tick; } catch (_) { /* the position is a nicety */ }
    // iOS will not start a new AudioContext without a touch, so playback is not restarted on its own: the song waits
    // where it was and one press of Play continues. (A transport that "plays" into a dead context just freezes.)
    if (wasPlaying) {
        // Say what happened: "while the app was away" is only true when iOS closed the context behind our back
        const msg = reason === 'playback stalled'
            ? 'Audio did not start, so it was reset. Press Play to continue.'
            : reason === 'closed while away'
                ? 'Audio was reset while the app was away. Press Play to continue.'
                : 'Audio was reset. Press Play to continue.';
        showToast(msg, 'info', 6000, 'synth-reset');
    }
}

// The synth's context reports 'closed' / 'interrupted' the moment it happens, even in the background
onSynthContextState((state) => {
    if (!currentApi || synthPlayerState.audioSyncEnabled) return;
    if (state === 'closed') {
        // Hidden: the return check above reopens it; visible: do it now. A throwaway context closing at setup is not it.
        if (!document.hidden && isSynthContextDead()) rebuildDeadSynth('closed', { resume: synthPlayerState.isPlaying });
    } else if (state === 'interrupted' && !document.hidden && !synthPlayerState.isPlaying) {
        recoverAudioContexts().catch(() => {});
    }
});

// Playback that says "playing" while the tick does not move means the synth is dead in a way no state event reported
// (a worker that stopped). Checked after every Play press. Only the tick is judged: a context's own clock is not a
// reliable signal (the one found can be idle while another drives the output, and it reads 0 for a while on a fresh page).
async function watchPlaybackStall(api) {
    if (!synthPlayerState.isReady || synthPlayerState.audioSyncEnabled) return;
    const tick = api.tickPosition;
    // The first start after a load can be slow on iOS (SoundFont, context resume), and a slow start is not a dead synth:
    // keep watching for a few seconds, nudge a suspended context, and rebuild only if the tick never moves
    const started = performance.now();
    const patienceMs = 5000;
    let nudged = false;
    while (performance.now() - started < patienceMs) {
        await new Promise((r) => setTimeout(r, 900));
        if (api !== currentApi || !synthPlayerState.isPlaying || document.hidden) return;
        if (Math.abs(api.tickPosition - tick) >= 20) return;
        if (!nudged && performance.now() - started > 1800) {
            nudged = true;
            recoverAudioContexts().catch(() => {});
        }
    }
    rebuildDeadSynth('playback stalled', { resume: true });
}

// After a play press, check the AudioContext really runs. A context that stays suspended or
// interrupted after backgrounding is retried on the next touch (the gesture handler resumes it);
// if it still will not run, rebuild the synth (soundfont/worklet reload) once and play again.
let audioRebuilding = false;
async function verifySynthAudioAfterPlay(api) {
    if (synthPlayerState.audioSyncEnabled) return;
    watchPlaybackStall(api).catch(() => {});
    if (audioRebuilding) return;
    const ok = await recoverAudioContexts();
    if (ok || api !== currentApi || !synthPlayerState.isPlaying) return;
    audioRebuilding = true;
    try {
        console.warn('[Synth Player] AudioContext would not resume; rebuilding synth');
        await reloadSynthSoundFonts();
        if (api === currentApi) {
            await recoverAudioContexts();
            if (!synthPlayerState.isPlaying) currentApi.play();
        }
    } catch (e) {
        console.error('[Synth Player] Audio rebuild failed:', e);
    } finally {
        audioRebuilding = false;
    }
}

// On desktop Linux (the Flatpak's webview) a cold synth rendered too slowly and the first seconds of the first play
// were distorted; 300 ms did not prevent it, so the warm-up there runs long enough for the script engine to tier up.
// Android reports a Linux platform too, so it is excluded.
const isDesktopLinux = typeof navigator !== 'undefined' && /Linux/i.test(navigator.platform || '') && !/android/i.test(navigator.userAgent || '');
const WARM_UP_MS = isDesktopLinux ? 4000 : 300;
const READY_TIMEOUT_MS = 15000;

/**
 * Part of loading a score: wait for the synth to be ready, then run the muted warm-up so the
 * user's first real play starts promptly (measured: first start ~450-550 ms late, second ~40 ms).
 * Resolves true if it warmed, false if skipped (not ready in time, song changed, or the browser
 * has not allowed audio yet). Never rejects.
 */
export async function warmUpAfterLoad(onWarming) {
    const api = currentApi;
    if (!api) return false;
    try {
        const start = performance.now();
        while (currentApi === api && !jamPlayerControl.isReady() && performance.now() - start < READY_TIMEOUT_MS) {
            await new Promise((r) => setTimeout(r, 50));
        }
        if (currentApi !== api || !jamPlayerControl.isReady()) return false;
        // Without a prior user gesture a browser keeps the audio context suspended, so there is nothing to warm
        if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return false;
        // Nor while the app is away: the audio may not start until it is back. A count-in or jam start warms it then
        if (document.hidden) return false;
        onWarming?.();
        const warmed = await jamPlayerControl.warmUp(WARM_UP_MS);
        // The muted warm-up suppresses the visual handlers, so the view's first scroll anchoring (a large layout pass
        // that is a ~450 ms stall when first done cold at the first real play) is done here, behind the loading card.
        // No-op in page mode.
        if (currentApi === api && !synthPlayerState.isPlaying) updateContinuousPlaybackScroll(api.tickPosition, true);
        return warmed;
    } catch (e) {
        console.warn('[Synth Player] post-load warm-up failed:', e);
        return false;
    }
}

/** The attached AlphaTab api and its score, or nulls. Read-only access for views such as the bar ruler. */
export function getPlayerContext() {
    return { api: currentApi, score: currentScore };
}

/** A score with bars is attached: Guitar Pro, or a MIDI file's virtual score on a text tab. */
export const hasAttachedScore = () => Boolean(currentApi && currentScore?.masterBars?.length);

export function isSynthAvailable() {
    const synthBtn = document.getElementById('synthToggleBtn');
    return Boolean(synthBtn && synthBtn.style.display !== 'none' && currentApi);
}

export function isSynthPlaying() {
    return Boolean(synthPlayerState.isPlaying);
}

// The lock screen shows the open song and its cover
setNowPlayingProvider(() => {
    const file = gpState.currentFile;
    if (!file) return null;
    return {
        title: file.librarySongTitle || file.songTitle || file.tabName || (file.name || '').replace(/\.[^/.]+$/, ''),
        artist: file.artist || '',
        album: file.album || '',
        coverUrl: file.coverUrl || '',
    };
});

// Lock screen and Control Center buttons press the same play button as the reader, so casting (the TV is the one
// played or paused, the local synth follows it) and a count-in behave as they do on screen
registerSoundControls('synth', {
    play: () => { if (!synthPlayerState.isPlaying) playPauseSynth(); },
    pause: () => { if (synthPlayerState.isPlaying) playPauseSynth(); },
    seekBy: (sec) => seekSynthBySongMs(sec * 1000),
    seekTo: (sec) => seekSynthToSongMs(sec * 1000),
});

// Song position for the lock screen's bar and times (song seconds, not the speed-scaled clock the synth keeps)
let lockPosAt = 0;
function pushLockScreenPosition(force = false) {
    const now = performance.now();
    if (!force && now - lockPosAt < 1000) return;
    lockPosAt = now;
    setLockScreenPosition('synth', toSongMs(synthPlayerState.endTime) / 1000, toSongMs(synthPlayerState.currentTime) / 1000, currentSpeedFactor());
}

function seekSynthToSongMs(songMs) {
    if (!currentApi || synthPlayerState.endTime <= 0) return;
    const rawEnd = synthPlayerState.endTime;
    const targetMs = Math.min(rawEnd, Math.max(0, songMs / currentSpeedFactor()));
    cancelCountIn();
    if (interceptTransport('seekMs', { timeMs: toSongMs(targetMs) })) return;
    try {
        currentApi.timePosition = targetMs;
        synthPlayerState.currentTime = targetMs;
        updateSynthUI();
        pushLockScreenPosition(true);
    } catch (e) {
        console.error('[Synth Player] Lock screen seek error:', e);
    }
}

function seekSynthBySongMs(deltaSongMs) {
    seekSynthToSongMs(toSongMs(synthPlayerState.currentTime) + deltaSongMs);
}

/**
 * Pause Synth playback
 */
export function pauseSynthPlayer() {
    cancelCountIn();
    showPaused('synth');
    if (!currentApi) return;
    try {
        currentApi.pause();
    } catch (e) {
        console.error('[Synth Player] Pause error:', e);
    }
    if (synthPlayerState.isPlaying) {
        synthPlayerState.isPlaying = false;
        updateSynthUI();
    }
}

/**
 * Rewind to start
 */
export function rewindSynth() {
    if (!currentApi) return;
    cancelCountIn();
    if (interceptTransport('seekMs', { timeMs: 0 })) return;
    try {
        currentApi.timePosition = 0;
        synthPlayerState.currentTime = 0;
        updateSynthUI();
    } catch (e) {
        console.error('[Synth Player] Rewind error:', e);
    }
}

/**
 * Seek back 10 seconds (or to 0 if within first 10s)
 */
export function rewindSynth10Seconds() {
    if (!currentApi) return;
    try {
        const currentMs = (synthPlayerState.currentTime !== undefined && synthPlayerState.currentTime !== null)
            ? synthPlayerState.currentTime
            : (currentApi.timePosition || 0);
        const targetMs = Math.max(0, currentMs - 10000);
        cancelCountIn();
        if (interceptTransport('seekMs', { timeMs: toSongMs(targetMs) })) return;
        currentApi.timePosition = targetMs;
        synthPlayerState.currentTime = targetMs;
        updateSynthUI();
    } catch (e) {
        console.error('[Synth Player] Back 10s error:', e);
    }
}

/**
 * Seek to a percentage position (0 to 1)
 */
export function seekSynthPercent(percent) {
    if (!currentApi || synthPlayerState.endTime <= 0) return;
    const targetMs = Math.round(percent * synthPlayerState.endTime);
    cancelCountIn();
    if (interceptTransport('seekMs', { timeMs: toSongMs(targetMs) })) return;
    try {
        currentApi.timePosition = targetMs;
        synthPlayerState.currentTime = targetMs;
        updateSynthUI();
    } catch (e) {
        console.error('[Synth Player] Seek error:', e);
    }
}

/**
 * Set playback speed
 */
export function setPlaybackSpeed(speed) {
    if (interceptTransport('speed', { speed })) return;
    setPlaybackSpeedLocal(speed);
}

/**
 * Nudge playback speed by a percentage step, clamped to the 10-200% range the speed controls allow
 * @returns {number} the resulting speed as a percentage
 */
export function adjustPlaybackSpeed(deltaPct) {
    const currentPct = Math.round(synthPlayerState.playbackSpeed * 100);
    const newPct = Math.min(200, Math.max(10, currentPct + deltaPct));
    if (newPct !== currentPct) setPlaybackSpeed(newPct / 100);
    return newPct;
}

function setPlaybackSpeedLocal(speed) {
    synthPlayerState.playbackSpeed = speed;
    if (currentApi) {
        try {
            currentApi.playbackSpeed = speed;
        } catch (e) {
            console.error('[Synth Player] Set speed error:', e);
        }
    }
    cancelPendingClicks(); // their delays were worked out at the old speed; the next tick schedules them again
    clickLastNow = null;
    pushLockScreenPosition(true);
    emitTransportEvent('speed', { speed });
    updateSynthUI();
}

// The metronome and count-in clicks are rendered here rather than by AlphaTab's synth, which plays them from the loaded
// SoundFonts' drum kit and so changes (or loses) the click whenever a custom SoundFont is active. They are not taken from
// AlphaTab's metronome events either: those arrive late above 100% speed. Instead a timer reads the song position and
// schedules the clicks that are about to fall due on our own AudioContext, ahead of time on its clock.
let clickContext = null;
const CLICK_LOOKAHEAD_MS = 120; // of real time
const CLICK_START_GRACE_MS = 120;
const pendingClicks = new Set();
let fileClicks = null; // a MIDI file's clicks, from readMidiFile
let clickCache = null; // a score's clicks: { lookup, clicks, timeline }, rebuilt when the tick lookup is replaced
let clickTimer = 0;
let clickNext = 0;
let clickLastNow = null;
let countInDownbeatIndex = null;
let activeCountInCancel = null;
let countInGen = 0;

/** Ensures `clickContext` exists and is running so scheduled count-in beats start without cold-start delay. */
export async function ensureClickContextRunning() {
    try {
        if (!clickContext) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return null;
            clickContext = new Ctx();
            registerAudioContext(clickContext);
        }
        if (clickContext.state !== 'running') {
            await clickContext.resume().catch(() => {});
        }
        return clickContext;
    } catch (_) {
        return null;
    }
}

export function playClick(accent, delaySec = 0) {
    try {
        if (!clickContext) {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return null;
            clickContext = new Ctx();
            registerAudioContext(clickContext);
        }
        const ctx = clickContext;
        if (ctx.state !== 'running') ctx.resume().catch(() => {});
        return scheduleClickSound(ctx, ctx.currentTime + Math.max(0, delaySec), accent);
    } catch (_) { return null; }
}

function scheduleClick(accent, delaySec) {
    const nodes = playClick(accent, delaySec);
    if (!nodes) return null;
    pendingClicks.add(nodes);
    nodes.osc.onended = () => { pendingClicks.delete(nodes); try { nodes.gain.disconnect(); } catch (_) {} };
    return nodes;
}

/**
 * Schedules one bar of count-in clicks on `clickContext` and invokes `onStart()` at the end of the bar.
 * When `includeDownbeat` is true, also schedules the song's downbeat click at `t0 + beats * stepSec` on
 * `clickContext` so the count-in -> metronome handoff is sample-accurate.
 * Call `ensureClickContextRunning()` first so `clickContext.currentTime` is advancing.
 * Returns a `cancel()` function that stops scheduled clicks and cancels `onStart`.
 */
export function scheduleCountInClicks({ beats, intervalMs, onStart, includeDownbeat = false }) {
    let done = false;
    let timer = 0;
    const beatTimers = [];
    const nodes = [];
    const ctx = clickContext;
    const stepSec = intervalMs / 1000;
    if (ctx && ctx.state === 'running') {
        const t0 = ctx.currentTime + 0.02;
        for (let n = 0; n < beats; n++) {
            const delaySec = Math.max(0, t0 + n * stepSec - ctx.currentTime);
            const item = scheduleClick(n === 0, delaySec);
            if (item) nodes.push(item);
            beatTimers.push(setTimeout(() => {
                if (!done) showCountInBeat(n + 1, beats);
            }, delaySec * 1000));
        }
        if (includeDownbeat) {
            const downbeatDelay = Math.max(0, t0 + beats * stepSec - ctx.currentTime);
            const item = scheduleClick(true, downbeatDelay);
            if (item) nodes.push(item);
        }
        const totalMs = Math.max(0, (t0 + beats * stepSec - ctx.currentTime) * 1000);
        timer = setTimeout(() => {
            if (done) return;
            done = true;
            timer = 0;
            hideCountInDisplay();
            onStart();
        }, totalMs);
    } else {
        let n = 0;
        const step = () => {
            if (done) return;
            if (n >= beats) {
                done = true;
                timer = 0;
                hideCountInDisplay();
                onStart();
                return;
            }
            showCountInBeat(n + 1, beats);
            playClick(n === 0);
            n++;
            timer = setTimeout(step, intervalMs);
        };
        step();
    }
    return () => {
        if (done) return;
        done = true;
        if (timer) { clearTimeout(timer); timer = 0; }
        for (const t of beatTimers) clearTimeout(t);
        hideCountInDisplay({ immediate: true });
        for (const item of nodes) {
            pendingClicks.delete(item);
            try { item.osc.onended = null; item.osc.stop(); item.osc.disconnect(); item.gain.disconnect(); } catch (_) {}
        }
    };
}

function cancelPendingClicks() {
    for (const { osc, gain } of pendingClicks) {
        try { osc.onended = null; osc.stop(); osc.disconnect(); gain.disconnect(); } catch (_) {}
    }
    pendingClicks.clear();
}

/** The clicks of the loaded song as `{ clicks, timeline }` (timeline is null for a MIDI file), or null if not ready. */
function currentClicks() {
    if (fileClicks) return { clicks: fileClicks, timeline: null };
    if (!currentApi) return null;
    const lookup = getMidiTickLookup(currentApi);
    if (!lookup) return null;
    if (!clickCache || clickCache.lookup !== lookup) {
        try {
            const played = playedBarsFromLookup(lookup);
            const timeline = buildScoreTimeline(played, currentApi.score?.tempo);
            clickCache = { lookup, played, clicks: buildClickList(played, timeline), timeline, masks: new Map() };
        } catch (_) { return null; }
    }
    return clickCache;
}

function firstClickAtOrAfter(clicks, ms) {
    let lo = 0;
    let hi = clicks.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (clicks[mid].ms < ms) lo = mid + 1; else hi = mid;
    }
    return lo;
}

const drumTrackIndices = () => (currentScore?.tracks || []).map((t, i) => (isDrumTrack(t) ? i : -1)).filter((i) => i >= 0);

/** Can "Without drums" work here: a score (not a MIDI file) with drum notes. It is read from the notation, whatever sounds. */
export function canClickWithoutDrums() {
    if (!currentApi || fileClicks) return false;
    const song = currentClicks();
    if (!song?.played) return false;
    song.hasDrums ??= drumHitTicks(currentApi.score, song.played, drumTrackIndices()).length > 0;
    return song.hasDrums;
}

/** The drum tracks this device is playing now: not muted, soloed out, turned down to nothing or silenced with the synth. */
function audibleDrumTracks() {
    // While casting this device is silent, but the TV still plays the drum tracks
    if (!castMuted && effectiveVolume() === 0) return [];
    const anySolo = (currentScore?.tracks || []).some((_, i) => mixerFor(i).solo);
    return drumTrackIndices().filter((i) => {
        const m = mixerFor(i);
        if (m.volume === 0) return false;
        if (jamAudioTracks) return jamAudioTracks.includes(i);
        if (jamMuteTracks) return !jamMuteTracks.includes(i);
        return !m.mute && (!anySolo || m.solo);
    });
}

/**
 * Which of the song's clicks sound under "Without drums" (an array of booleans, in the order of buildClickList), or
 * null when they all do. Under the synth only the drum tracks being heard count; a recording takes every drum track
 * as written, since the synth's mixer says nothing about it.
 */
export function drumClickMask({ recording = false } = {}) {
    if (!synthPlayerState.metronomeWithoutDrums || !canClickWithoutDrums()) return null;
    const song = currentClicks();
    const tracks = recording || synthPlayerState.audioSyncEnabled ? drumTrackIndices() : audibleDrumTracks();
    if (!tracks.length) return null;
    const key = tracks.join();
    if (!song.masks.has(key)) {
        song.masks.set(key, clicksWithoutDrums(playedBeats(song.played), drumHitTicks(currentApi.score, song.played, tracks)));
    }
    return song.masks.get(key);
}

function clickTick() {
    // While casting the TV has the clicks, mixed into its sound (cast/castRender.js)
    if (castMuted || !synthPlayerState.isPlaying || !synthPlayerState.metronomeEnabled || warmingUp || !currentApi) {
        clickLastNow = null;
        return;
    }
    const song = currentClicks();
    if (!song) return;
    const { clicks, timeline } = song;
    const speed = currentSpeedFactor();
    const nowMs = jamPlayerControl.timeMs();
    let grace = 5;
    const isReset = clickLastNow === null || nowMs < clickLastNow - 260 * speed || nowMs - clickLastNow > 400 * speed;
    if (isReset) {
        // A seek, a loop wrap or a first tick: what was scheduled belongs to another position
        // The click of the beat playback starts on is only a few ms behind by the first tick, and is still played
        if (clickLastNow !== null) cancelPendingClicks();
        clickNext = firstClickAtOrAfter(clicks, nowMs - CLICK_START_GRACE_MS * speed);
        if (clickLastNow === null && countInDownbeatIndex !== null) {
            clickNext = Math.max(clickNext, countInDownbeatIndex + 1);
            countInDownbeatIndex = null;
        }
        grace = CLICK_START_GRACE_MS;
        clickLastNow = nowMs;
    } else {
        clickLastNow = Math.max(clickLastNow, nowMs);
    }
    let loopEndMs = Infinity;
    if (synthPlayerState.loopEnabled && currentScore?.masterBars?.length) {
        const lastBar = currentScore.masterBars[synthPlayerState.loopEndMeasure - 1];
        if (lastBar) {
            if (typeof lastBar.endMs === 'number') {
                loopEndMs = lastBar.endMs;
            } else if (timeline) {
                loopEndMs = tickToScoreMs(timeline, lastBar.start + lastBar.calculateDuration());
            }
        }
    }
    const mask = drumClickMask();
    while (clickNext < clicks.length) {
        const click = clicks[clickNext];
        if (click.ms > nowMs + CLICK_LOOKAHEAD_MS * speed) break;
        const sounds = !mask || mask[clickNext];
        clickNext++;
        if (click.ms >= loopEndMs) break;
        if (sounds && click.ms >= nowMs - grace * speed) scheduleClick(click.accent, Math.max(0, (click.ms - nowMs) / speed / 1000));
    }
}

/**
 * The score's beats as `{ tick, accent }`, and which of them the metronome sounds (null: all), for a sound made elsewhere
 * (the cast's). Null when the loaded song has no score.
 */
export function scoreMetronome({ recording = false } = {}) {
    const song = currentClicks();
    if (!song?.played) return null;
    return { beats: playedBeats(song.played), mask: drumClickMask({ recording }), on: synthPlayerState.metronomeEnabled };
}

function stopClickTimer() {
    clearInterval(clickTimer);
    clickTimer = 0;
    clickLastNow = null;
    countInDownbeatIndex = null;
    cancelPendingClicks();
}

/** Runs the click timer exactly while the synth plays with the metronome on; idempotent. */
function syncClickTimer() {
    const wanted = synthPlayerState.isPlaying && synthPlayerState.metronomeEnabled;
    if (wanted && !clickTimer) {
        clickLastNow = null;
        clickTimer = setInterval(clickTick, 25);
    } else if (!wanted && clickTimer) {
        stopClickTimer();
    }
}

function cancelCountIn() {
    countInGen++;
    if (!activeCountInCancel) return;
    const cancel = activeCountInCancel;
    activeCountInCancel = null;
    cancel();
}

/**
 * Waits until the synth is ready, audio contexts are running, and the synth has been warmed up,
 * then plays one bar of AudioContext-scheduled clicks before starting playback. Returns false when
 * the song's clicks are not known or count-in is off for this bar, so playback starts at once instead.
 */
function startCountIn() {
    const song = currentClicks();
    if (!song?.clicks.length) return false;
    const { clicks } = song;
    const speed = currentSpeedFactor();
    const nowMs = jamPlayerControl.timeMs();
    let i = Math.min(clicks.length - 1, firstClickAtOrAfter(clicks, nowMs));
    while (i > 0 && !clicks[i].accent) i--;
    const isBeatOne = nowMs <= clicks[0].ms + 40;
    if (!shouldCountInForBar(synthPlayerState.countInMode, isBeatOne)) return false;
    let beats = 1;
    while (clicks[i + beats] && !clicks[i + beats].accent) beats++;
    const barMs = clicks[i + beats] ? clicks[i + beats].ms - clicks[i].ms : (i > 0 ? clicks[i].ms - clicks[i - 1].ms : 500) * beats;
    const intervalMs = Math.min(3000, Math.max(100, barMs / beats / speed)) || 500 / speed;
    const api = currentApi;
    const gen = ++countInGen;
    activeCountInCancel = () => {};
    (async () => {
        if (!jamPlayerControl.isReady()) {
            const deadline = performance.now() + READY_TIMEOUT_MS;
            while (gen === countInGen && api === currentApi && !jamPlayerControl.isReady() && performance.now() < deadline) {
                await new Promise((r) => setTimeout(r, 50));
            }
            if (gen !== countInGen || api !== currentApi || !jamPlayerControl.isReady()) {
                if (gen === countInGen) activeCountInCancel = null;
                return;
            }
        }
        if (!areTrackedAudioContextsRunning()) {
            await recoverAudioContexts(600);
        }
        await ensureClickContextRunning();
        if (gen !== countInGen || api !== currentApi || synthPlayerState.isPlaying) {
            if (gen === countInGen) activeCountInCancel = null;
            return;
        }
        if (!warmedUp && !warmingUp) {
            await jamPlayerControl.warmUp(WARM_UP_MS);
            if (gen !== countInGen || api !== currentApi || synthPlayerState.isPlaying) {
                if (gen === countInGen) activeCountInCancel = null;
                return;
            }
        }
        const startClickIdx = firstClickAtOrAfter(clicks, jamPlayerControl.timeMs() - 20 * speed);
        const mask = drumClickMask();
        const includeDownbeat = Boolean(
            synthPlayerState.metronomeEnabled &&
            clicks[startClickIdx] &&
            Math.abs(clicks[startClickIdx].ms - jamPlayerControl.timeMs()) < 40 * speed &&
            (!mask || mask[startClickIdx])
        );
        activeCountInCancel = scheduleCountInClicks({
            beats,
            intervalMs,
            includeDownbeat,
            onStart: () => {
                activeCountInCancel = null;
                if (gen !== countInGen || api !== currentApi) return;
                countInDownbeatIndex = includeDownbeat ? startClickIdx : null;
                api.play();
                verifySynthAudioAfterPlay(api);
            }
        });
    })().catch((e) => {
        console.error('[Synth Player] Count-in error:', e);
        if (gen === countInGen) activeCountInCancel = null;
    });
    return true;
}

/**
 * Toggle metronome
 */
export function toggleMetronome(force = null) {
    const newState = force !== null ? force : !synthPlayerState.metronomeEnabled;
    synthPlayerState.metronomeEnabled = newState;
    syncClickTimer();
    updateSynthUI();
}

/** Turns the metronome on in one of its two ways, for this song. */
export function setMetronomeWithoutDrums(withoutDrums) {
    synthPlayerState.metronomeWithoutDrums = Boolean(withoutDrums);
    cancelPendingClicks();
    clickLastNow = null;
    toggleMetronome(true);
}

/** Marks the Off | On | Without drums choice. Without the third button (see practiceCaps.js), "On" stands for both. */
export function syncMetronomeChoice() {
    const group = document.getElementById('synthMetronomeChoice');
    if (!group) return;
    const drums = group.querySelector('[data-metronome="drums"]');
    const chosen = !synthPlayerState.metronomeEnabled ? 'off'
        : (synthPlayerState.metronomeWithoutDrums && !drums?.hasAttribute('data-cap-hidden') ? 'drums' : 'on');
    group.querySelectorAll('[data-metronome]').forEach((b) => {
        const on = b.dataset.metronome === chosen;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
    });
    const dockMetro = document.getElementById('dockMetroBtn');
    if (dockMetro) {
        dockMetro.classList.toggle('active-audio-mode', Boolean(synthPlayerState.metronomeEnabled));
        dockMetro.setAttribute('aria-pressed', String(Boolean(synthPlayerState.metronomeEnabled)));
    }
}

function chooseMetronome(choice) {
    if (choice === 'off') { toggleMetronome(false); return; }
    const drums = document.querySelector('#synthMetronomeChoice [data-metronome="drums"]');
    // Where "Without drums" is not offered, pressing On keeps the remembered way for the songs that have it
    if (drums?.hasAttribute('data-cap-hidden')) toggleMetronome(true);
    else setMetronomeWithoutDrums(choice === 'drums');
}

/** Marks the Off | On | Beginning only count-in choice. */
export function syncCountInChoice() {
    const group = document.getElementById('synthCountInChoice');
    if (!group) return;
    const chosen = synthPlayerState.countInMode || 'off';
    group.querySelectorAll('[data-count-in]').forEach((b) => {
        const on = b.dataset.countIn === chosen;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
    });
}

/**
 * Cycle or set count-in mode ('off' | 'on' | 'beginning', or boolean for compatibility).
 */
export function toggleCountIn(force = null) {
    const next = force !== null ? normalizeCountInMode(force) : nextCountInMode(synthPlayerState.countInMode);
    synthPlayerState.countInMode = next;
    synthPlayerState.countInEnabled = next !== 'off';
    updateSynthUI();
}

export const scoreOptionsState = {
    isOpen: false,
    isAvailable: false
};

/**
 * Show / Enable top bar Score Options button (when notation options are available)
 */
export function showScoreOptions(fileType = 'gp') {
    scoreOptionsState.isAvailable = true;
    const btn = document.getElementById('topBarSongTitleBtn');
    const chevron = btn?.querySelector('.song-title-chevron');
    const notationSection = document.getElementById('scoreOptionsNotationStyleSection');
    const stringCountSection = document.getElementById('scoreOptionsStringCountSection');
    const tracksSection = document.getElementById('synthTrackVisibilitySection');
    const pdfSection = document.getElementById('scoreOptionsPdfSection');
    const exportPdfBtn = document.getElementById('exportPDFBtn');
    const exportSourceBtn = document.getElementById('exportSourceTabBtn');

    if (btn) {
        btn.classList.remove('disabled', 'is-static');
        btn.removeAttribute('disabled');
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('aria-disabled', 'false');
        const songTitleEl = document.getElementById('topBarSongTitle');
        const displayName = songTitleEl?.textContent || '';
        btn.title = displayName ? `${displayName} - Song menu` : 'Song menu';
    }
    if (chevron) {
        chevron.style.display = '';
    }

    if (fileType === 'gp') {
        if (notationSection) notationSection.style.display = '';
        if (stringCountSection) stringCountSection.style.display = '';
        if (pdfSection) pdfSection.style.display = 'none';
        if (exportPdfBtn) exportPdfBtn.style.display = '';
        fretboardController.setScoreAvailable(true);
    } else if (fileType === 'pdf') {
        if (notationSection) notationSection.style.display = 'none';
        if (stringCountSection) stringCountSection.style.display = 'none';
        if (tracksSection) tracksSection.style.display = 'none';
        if (pdfSection) pdfSection.style.display = '';
        const condensePdfCheckbox = document.getElementById('condensePdfMode');
        if (exportPdfBtn) exportPdfBtn.style.display = (condensePdfCheckbox && condensePdfCheckbox.checked) ? '' : 'none';
        fretboardController.setScoreAvailable(false);
    } else {
        // txt or other
        if (notationSection) notationSection.style.display = 'none';
        if (stringCountSection) stringCountSection.style.display = 'none';
        if (tracksSection) tracksSection.style.display = 'none';
        if (pdfSection) pdfSection.style.display = 'none';
        if (exportPdfBtn) exportPdfBtn.style.display = 'none';
        fretboardController.setScoreAvailable(false);
    }
    if (exportSourceBtn) {
        exportSourceBtn.style.display = '';
    }
}

/**
 * Hide / Disable top bar Score Options (when no file is loaded)
 */
export function hideScoreOptions() {
    scoreOptionsState.isAvailable = false;
    clearOverrides();
    toggleScoreOptionsPanel(false);
    const adaptSection = document.getElementById('scoreOptionsAdaptSection');
    if (adaptSection) adaptSection.style.display = 'none';
    const btn = document.getElementById('topBarSongTitleBtn');
    const chevron = btn?.querySelector('.song-title-chevron');
    const notationSection = document.getElementById('scoreOptionsNotationStyleSection');
    const stringCountSection = document.getElementById('scoreOptionsStringCountSection');
    const tracksSection = document.getElementById('synthTrackVisibilitySection');
    const pdfSection = document.getElementById('scoreOptionsPdfSection');
    const exportPdfBtn = document.getElementById('exportPDFBtn');
    const exportSourceBtn = document.getElementById('exportSourceTabBtn');

    if (btn) {
        btn.classList.add('disabled', 'is-static');
        btn.removeAttribute('aria-expanded');
        btn.setAttribute('aria-disabled', 'true');
        const songTitleEl = document.getElementById('topBarSongTitle');
        const displayName = songTitleEl?.textContent || '';
        btn.title = displayName || '';
    }
    if (chevron) {
        chevron.style.display = 'none';
    }
    if (notationSection) {
        notationSection.style.display = 'none';
    }
    if (stringCountSection) {
        stringCountSection.style.display = 'none';
    }
    fretboardController.setScoreAvailable(false);
    if (tracksSection) {
        tracksSection.style.display = 'none';
    }
    if (pdfSection) {
        pdfSection.style.display = 'none';
    }
    if (exportPdfBtn) {
        exportPdfBtn.style.display = 'none';
    }
    if (exportSourceBtn) {
        exportSourceBtn.style.display = 'none';
    }
}

export function updateScoreOptionsPanelPosition() {
    const panel = document.getElementById('scoreOptionsDropdownPanel');
    const toggleBtn = document.getElementById('topBarSongTitleBtn');
    if (!panel || !toggleBtn || !scoreOptionsState.isOpen) return;

    const rect = toggleBtn.getBoundingClientRect();
    if (window.innerWidth <= 576) {
        panel.style.position = 'fixed';
        panel.style.top = `${rect.bottom + 8}px`;
        panel.style.left = '0.5rem';
        panel.style.right = '0.5rem';
        panel.style.width = 'auto';
        panel.style.transform = 'none';
        return;
    }

    panel.style.width = '';
    placePanel(panel, toggleBtn, 8, 'left');
}

/**
 * Toggle collapsible score & notation options panel
 */
export function toggleScoreOptionsPanel(forceState = null) {
    const panel = document.getElementById('scoreOptionsDropdownPanel');
    const toggleBtn = document.getElementById('topBarSongTitleBtn');

    if (!panel) return;

    if (!scoreOptionsState.isAvailable && forceState !== false) {
        panel.style.display = 'none';
        toggleBtn?.classList.remove('active');
        toggleBtn?.setAttribute('aria-expanded', 'false');
        scoreOptionsState.isOpen = false;
        return;
    }

    const newState = forceState !== null ? forceState : !scoreOptionsState.isOpen;
    scoreOptionsState.isOpen = newState;

    if (newState) {
        // Close other panels if open, without interrupting audio playback
        toggleSynthPanel(false);
        toggleYouTubePanel(false);
        document.getElementById('pdfBookmarksPanelCloseBtn')?.click();

        document.dispatchEvent(new CustomEvent('scoreoptions:open'));
        updateScoreOptionsPanelPosition();
        showPanel(panel, 'block');
        toggleBtn?.classList.add('active');
        toggleBtn?.setAttribute('aria-expanded', 'true');
        window.refreshSlidingPills?.(panel, true);
    } else {
        hidePanel(panel);
        toggleBtn?.classList.remove('active');
        toggleBtn?.setAttribute('aria-expanded', 'false');
    }
}

/**
 * Initialize all DOM event listeners for the Score Options Panel
 */
export function initScoreOptionsPanel() {
    hideScoreOptions();
    const toggleBtn = document.getElementById('topBarSongTitleBtn');
    const closeBtn = document.getElementById('scoreOptionsPanelCloseBtn');

    toggleBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!scoreOptionsState.isAvailable) return;
        toggleScoreOptionsPanel();
    });

    closeBtn?.addEventListener('click', () => {
        toggleScoreOptionsPanel(false);
    });

    // Close panel when clicking outside
    document.addEventListener('click', (e) => {
        const panel = document.getElementById('scoreOptionsDropdownPanel');
        const toggleBtn = document.getElementById('topBarSongTitleBtn');

        if (scoreOptionsState.isOpen && panel && !panel.contains(e.target) && !toggleBtn?.contains(e.target)) {
            toggleScoreOptionsPanel(false);
        }
    });

    window.addEventListener('resize', updateScoreOptionsPanelPosition);
    document.addEventListener('fullscreenchange', updateScoreOptionsPanelPosition);
}

/**
 * Show / Hide top bar Synth container
 */
export function showSynthPlayer() {
    const btn = document.getElementById('synthToggleBtn');
    if (btn) btn.style.display = 'inline-flex';
    updateGlobalRewindButton();
}

export function hideSynthPlayer() {
    const btn = document.getElementById('synthToggleBtn');
    if (btn) btn.style.display = 'none';
    updateGlobalRewindButton();
}

export function updateSynthPanelPosition() {
    const panel = document.getElementById('synthDropdownPanel');
    if (!panel || !synthPlayerState.isOpen) return;
    // Like the other menus: under the Sound word (phones turn it into a sheet in CSS)
    panel.classList.remove('popup-from-bottom');
    placePanel(panel, document.getElementById('soundToggleBtn'));
}

/**
 * Toggle collapsible synth settings panel
 */
export function toggleSynthPanel(forceState = null) {
    const panel = document.getElementById('synthDropdownPanel');
    const toggleBtn = document.getElementById('synthToggleBtn');
    const mobileBtn = document.getElementById('mobileSynthToggleBtn');

    if (!panel) return;

    const newState = forceState !== null ? forceState : !synthPlayerState.isOpen;
    synthPlayerState.isOpen = newState;

    if (newState) {
        setActiveAudioMode('synth');
        // Ensure YouTube panel and Score Options panel are closed and YouTube playback paused when opening synth panel
        toggleYouTubePanel(false);
        toggleScoreOptionsPanel(false);
        document.getElementById('pdfBookmarksPanelCloseBtn')?.click();

        updateSynthPanelPosition();
        showPanel(panel, 'block');
        toggleBtn?.classList.add('active');
        mobileBtn?.classList.add('active');
    } else {
        hidePanel(panel);
        panel.classList.remove('popup-from-bottom');
        toggleBtn?.classList.remove('active');
        mobileBtn?.classList.remove('active');
    }
}

/**
 * Initialize all DOM event listeners for the Synth Player
 */
export function initSynthPlayer() {
    hideSynthPlayer();
    syncSynthTrackModeLabels();
    const toggleBtn = document.getElementById('synthToggleBtn');
    const closeBtn = document.getElementById('synthPanelCloseBtn');
    const metronomeQuickBtn = document.getElementById('synthMetronomeQuickBtn');
    const metronomeChoice = document.getElementById('synthMetronomeChoice');
    const countInChoice = document.getElementById('synthCountInChoice');
    const speedButtons = document.querySelectorAll('#synthSpeedButtons button');
    const trackModeRadios = document.querySelectorAll('input[name="synthTrackMode"]');
    const loopSwitch = document.getElementById('synthLoopSwitch');
    const loopStartInput = document.getElementById('synthLoopStartMeasure');
    const loopEndInput = document.getElementById('synthLoopEndMeasure');

    toggleBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleSynthPanel();
    });

    window.addEventListener('resize', () => {
        if (!synthPlayerState.isOpen) return;
        updateSynthPanelPosition();
    });

    closeBtn?.addEventListener('click', () => {
        toggleSynthPanel(false);
    });

    metronomeQuickBtn?.addEventListener('click', () => {
        toggleMetronome();
    });

    metronomeChoice?.addEventListener('click', (e) => {
        const button = e.target.closest('[data-metronome]');
        if (button) chooseMetronome(button.dataset.metronome);
    });

    countInChoice?.addEventListener('click', (e) => {
        const button = e.target.closest('[data-count-in]');
        if (button) toggleCountIn(button.dataset.countIn);
    });

    trackModeRadios.forEach(radio => {
        radio.addEventListener('change', () => {
            if (!radio.checked) return;
            applyTrackModePreset(radio.value);
            rememberSongMix();
        });
    });

    loopSwitch?.addEventListener('change', () => {
        synthPlayerState.loopEnabled = loopSwitch.checked;
        applyLoopSettings();
        if (synthPlayerState.loopEnabled && !isWithinLoopRange()) {
            seekToLoopStart();
        }
        updateSynthUI();
    });

    const handleLoopStartChange = () => {
        const measureCount = currentScore?.masterBars?.length || 1;
        const value = Number.parseInt(loopStartInput.value, 10);
        if (Number.isFinite(value) && value >= 1) {
            const clampedStart = Math.min(measureCount, Math.max(1, value));
            synthPlayerState.loopStartMeasure = clampedStart;
            if (synthPlayerState.loopEndMeasure < clampedStart) {
                synthPlayerState.loopEndMeasure = clampedStart;
            }
            synthPlayerState.loopEnabled = true;
            applyLoopSettings();
            updateSynthUI();
        }
    };

    loopStartInput?.addEventListener('input', handleLoopStartChange);
    loopStartInput?.addEventListener('change', handleLoopStartChange);

    const handleLoopEndChange = () => {
        const measureCount = currentScore?.masterBars?.length || 1;
        const value = Number.parseInt(loopEndInput.value, 10);
        if (Number.isFinite(value) && value >= 1) {
            const clampedEnd = Math.min(measureCount, Math.max(1, value));
            synthPlayerState.loopEndMeasure = clampedEnd;
            if (synthPlayerState.loopStartMeasure > clampedEnd) {
                synthPlayerState.loopStartMeasure = clampedEnd;
            }
            synthPlayerState.loopEnabled = true;
            applyLoopSettings();
            updateSynthUI();
        }
    };

    loopEndInput?.addEventListener('input', handleLoopEndChange);
    loopEndInput?.addEventListener('change', handleLoopEndChange);

    document.getElementById('synthLoopStartMinusBtn')?.addEventListener('click', () => {
        const next = Math.max(1, synthPlayerState.loopStartMeasure - 1);
        synthPlayerState.loopStartMeasure = next;
        synthPlayerState.loopEnabled = true;
        applyLoopSettings();
        updateSynthUI();
    });
    document.getElementById('synthLoopStartPlusBtn')?.addEventListener('click', () => {
        const max = Math.max(1, synthPlayerState.loopEndMeasure - 1);
        const next = Math.min(max, synthPlayerState.loopStartMeasure + 1);
        synthPlayerState.loopStartMeasure = next;
        synthPlayerState.loopEnabled = true;
        applyLoopSettings();
        updateSynthUI();
    });
    document.getElementById('synthLoopEndMinusBtn')?.addEventListener('click', () => {
        const min = Math.min(synthPlayerState.loopStartMeasure + 1, currentScore?.masterBars?.length || 1);
        const next = Math.max(min, synthPlayerState.loopEndMeasure - 1);
        synthPlayerState.loopEndMeasure = next;
        synthPlayerState.loopEnabled = true;
        applyLoopSettings();
        updateSynthUI();
    });
    document.getElementById('synthLoopEndPlusBtn')?.addEventListener('click', () => {
        const max = currentScore?.masterBars?.length || 1;
        const next = Math.min(max, synthPlayerState.loopEndMeasure + 1);
        synthPlayerState.loopEndMeasure = next;
        synthPlayerState.loopEnabled = true;
        applyLoopSettings();
        updateSynthUI();
    });

    const speedMinusBtn = document.getElementById('synthSpeedMinusBtn');
    const speedPlusBtn = document.getElementById('synthSpeedPlusBtn');

    speedMinusBtn?.addEventListener('click', () => {
        const currentPct = Math.round(synthPlayerState.playbackSpeed * 100);
        const newPct = Math.max(10, currentPct - 1);
        setPlaybackSpeed(newPct / 100);
    });

    speedPlusBtn?.addEventListener('click', () => {
        const currentPct = Math.round(synthPlayerState.playbackSpeed * 100);
        const newPct = Math.min(200, currentPct + 1);
        setPlaybackSpeed(newPct / 100);
    });

    // Speed button handlers
    speedButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            const speed = parseFloat(btn.dataset.speed);
            if (!isNaN(speed)) {
                setPlaybackSpeed(speed);
            }
        });
    });

    // The panel stays open until the Synth or Original button (or its close control) is pressed; clicks on the score do not close it.

    const volumeSlider = document.getElementById('synthVolumeSlider');
    const volumeBadge = document.getElementById('synthVolumeBadge');
    volumeSlider?.addEventListener('input', (e) => {
        const val = parseInt(e.target.value, 10);
        const vol = Math.max(0, Math.min(100, isNaN(val) ? 100 : val)) / 100;
        synthPlayerState.masterVolume = vol;
        if (currentApi) {
            try {
                currentApi.masterVolume = effectiveVolume();
            } catch (_) {}
        }
        if (volumeBadge) {
            volumeBadge.textContent = `${Math.round(vol * 100)}%`;
        }
        setMasterVolume(vol); // also drives YouTube and local audio files, and saves the level
    });

    // Allow user to click to position cursor before or during playback in scroll mode
    const output = document.getElementById('output');
    output?.addEventListener('click', (e) => {
        if (!output.classList.contains('continuous-mode')) return;
        if (e.target && e.target.closest && e.target.closest('button, input, textarea, select, .fretboard-dock, .hud-pill-group, .track-select-pill, .modal')) return;
        if (!currentApi || !currentScore) return;

        const container = gpState.canvases[0]?.container;
        if (!container) return;
        if (e.target !== output && !container.contains(e.target)) return;

        const boundsLookup = currentApi.renderer?.boundsLookup;
        if (!boundsLookup || !boundsLookup.staffSystems || !boundsLookup.staffSystems.length) return;

        const rect = container.getBoundingClientRect();
        const relX = e.clientX - rect.left;
        const relY = e.clientY - rect.top;

        let beat = boundsLookup.getBeatAtPos(relX, relY);

        if (!beat && boundsLookup.staffSystems) {
            let bestSys = null;
            let minSysDist = Infinity;
            for (const sys of boundsLookup.staffSystems) {
                const top = sys.realBounds?.y ?? sys.visualBounds?.y ?? 0;
                const h = sys.realBounds?.h ?? sys.visualBounds?.h ?? 120;
                const bottom = top + h;
                if (relY >= top && relY <= bottom) {
                    bestSys = sys;
                    minSysDist = 0;
                    break;
                }
                const dist = relY < top ? (top - relY) : (relY - bottom);
                if (dist < minSysDist) {
                    minSysDist = dist;
                    bestSys = sys;
                }
            }

            if (bestSys) {
                const masterBar = bestSys.findBarAtPos(relX);
                if (masterBar) {
                    // In multi-track bars, find track bar closest vertically to click position
                    if (masterBar.bars && masterBar.bars.length > 0) {
                        let bestTrackBar = masterBar.bars[0];
                        let minTrackDist = Infinity;
                        for (const tb of masterBar.bars) {
                            const tbY = tb.realBounds?.y ?? tb.visualBounds?.y ?? 0;
                            const tbH = tb.realBounds?.h ?? tb.visualBounds?.h ?? 60;
                            const tbBottom = tbY + tbH;
                            const dist = (relY >= tbY && relY <= tbBottom) ? 0 : (relY < tbY ? (tbY - relY) : (relY - tbBottom));
                            if (dist < minTrackDist) {
                                minTrackDist = dist;
                                bestTrackBar = tb;
                            }
                        }

                        if (bestTrackBar && bestTrackBar.beats && bestTrackBar.beats.length > 0) {
                            let closest = bestTrackBar.beats[0];
                            let minDist = Infinity;
                            for (const b of bestTrackBar.beats) {
                                const bBounds = boundsLookup.findBeat(b.beat) || b;
                                const bX = bBounds ? (bBounds.visualBounds?.x ?? bBounds.realBounds?.x ?? 0) : 0;
                                const bW = bBounds ? (bBounds.realBounds?.w ?? bBounds.visualBounds?.w ?? 0) : 0;
                                // If click falls inside this beat's horizontal bounds, it is an exact hit
                                if (relX >= bX && relX <= bX + bW) {
                                    closest = b;
                                    minDist = 0;
                                    break;
                                }
                                const center = bX + bW / 2;
                                const d = Math.abs(relX - center);
                                if (d < minDist) {
                                    minDist = d;
                                    closest = b;
                                }
                            }
                            if (closest?.beat) {
                                beat = closest.beat;
                            }
                        }
                    }

                    if (!beat && typeof masterBar.findBeatAtPos === 'function') {
                        beat = masterBar.findBeatAtPos(relX);
                    }
                }
            }
        }

        if (beat) {
            if (scoreClickOverride) scoreClickOverride(beat, e);
            else applyCursorPositionFromBeat(beat);
        }
    });

    window.addEventListener('resize', updateSynthPanelPosition);
    document.addEventListener('fullscreenchange', updateSynthPanelPosition);

    updateSynthUI();
}


// --- Jam Mode remote control ----------------------------------------------
// These bypass the transport interceptor so remote-driven actions never loop
// back into the jam layer.
export const jamPlayerControl = {
    hasPlayer() {
        return Boolean(currentApi);
    },
    isReady() {
        return Boolean(currentApi && (synthPlayerState.isReady || synthPlayerState.soundFontLoaded || currentApi.isReadyForPlayback));
    },
    /**
     * Current song time in ms (speed independent). AlphaTab only updates timePosition on
     * position events, so extrapolate from the last one while playing (capped) to keep sync
     * measurements tight.
     */
    timeMs() {
        if (!synthPlayerState.isPlaying || !lastPositionEventAt) {
            return toSongMs(currentApi?.timePosition ?? synthPlayerState.currentTime ?? 0);
        }
        const elapsed = Math.min(250, Math.max(0, performance.now() - lastPositionEventAt));
        return lastPositionSongMs + elapsed * currentSpeedFactor();
    },
    /** Playback speed the synth is actually running at (includes any drift nudge). */
    actualSpeed() {
        return currentSpeedFactor();
    },
    snapshot() {
        return {
            playing: synthPlayerState.isPlaying,
            timeMs: jamPlayerControl.timeMs(),
            tick: currentApi?.tickPosition ?? 0,
            speed: synthPlayerState.playbackSpeed,
            loop: {
                enabled: synthPlayerState.loopEnabled,
                startMeasure: synthPlayerState.loopStartMeasure,
                endMeasure: synthPlayerState.loopEndMeasure
            },
            metronome: synthPlayerState.metronomeEnabled,
            countIn: synthPlayerState.countInEnabled
        };
    },
    /** Seek to song time `ms` (speed independent, as returned by timeMs()). */
    seekMs(ms) {
        if (!currentApi) return;
        const target = Math.max(0, ms) / currentSpeedFactor();
        try {
            currentApi.timePosition = target;
            lastPositionSongMs = Math.max(0, ms);
            lastPositionEventAt = performance.now();
            synthPlayerState.currentTime = target;
            updateSynthUI();
        } catch (e) {
            console.error('[Jam] seek error:', e);
        }
    },
    seekTick(tick) {
        if (!currentApi) return;
        try {
            currentApi.tickPosition = Math.max(0, tick);
            synthPlayerState.currentTime = currentApi.timePosition || 0;
            lastPositionEventAt = 0; // unknown until the next position event
            updateSynthUI();
        } catch (e) {
            console.error('[Jam] seek error:', e);
        }
    },
    play() {
        if (!currentApi) return;
        if (warmingUp) {
            // A real start arrived mid warm-up: the synth is already running, so keep it going
            // (the caller has just seeked) and surface the playing state that was suppressed.
            // If the warm-up already paused it, start for real instead.
            const wasPaused = warmUpPaused;
            warmingUp = false;
            warmUpPaused = false;
            currentApi.masterVolume = effectiveVolume();
            if (!wasPaused) {
                applyPlayerState(currentApi, 1);
                return;
            }
        }
        if (synthPlayerState.isPlaying) return;
        playPauseSynthLocal(true);
    },
    /**
     * Muted play/pause so the audio output, synth worker and buffers are running before the
     * first real start. Without it the first start lands ~80 ms late. Returns true if it ran.
     */
    async warmUp(durationMs = 300) {
        const api = currentApi;
        if (!api || warmingUp || synthPlayerState.isPlaying || !jamPlayerControl.isReady()) return false;
        warmingUp = true;
        const restoreRaw = api.timePosition || 0;
        try {
            api.masterVolume = 0;
            api.play();
            await new Promise((r) => setTimeout(r, durationMs));
            if (!warmingUp || currentApi !== api) return true; // aborted by a real play() or song change
            warmUpPaused = true;
            api.pause();
            await new Promise((r) => setTimeout(r, 60));
            if (!warmingUp || currentApi !== api) return true;
            api.timePosition = restoreRaw;
            warmedUp = true;
        } catch (e) {
            console.warn('[Jam] warm-up failed:', e);
        } finally {
            if (warmingUp && currentApi === api) {
                api.masterVolume = effectiveVolume();
                warmingUp = false;
            }
            if (currentApi === api && !warmingUp) warmUpPaused = false;
        }
        return true;
    },
    /** Jam host's "mute guests" option: silences the synth without touching the saved volume. */
    setMuted(on) {
        jamMuted = Boolean(on);
        if (currentApi) {
            try { currentApi.masterVolume = warmingUp ? 0 : effectiveVolume(); } catch (_) {}
        }
    },
    /** Track indices in the loaded score, for the host's assignment UI. `isTarget` marks guitar (or bass, in bass mode) tracks. */
    listTracks() {
        const bass = getInstrumentMode() === 'bass';
        return (currentScore?.tracks || []).map((t, i) => ({
            index: i,
            name: t.name || `Track ${i + 1}`,
            isTarget: bass ? isTrackBass(t) : isTrackGuitar(t)
        }));
    },
    /** Jam client: follow the host's per-track mix (see getMixerSnapshot), or null to hand the mixer back. */
    setHostMixer,
    /** Jam track assignment: `audio` / `view` are index arrays, or null for no restriction. */
    setTrackPolicy({ audio = null, view = null, mute = null } = {}) {
        const norm = (a) => (Array.isArray(a) && a.length ? a : null);
        jamAudioTracks = norm(audio);
        jamViewTracks = norm(view);
        jamMuteTracks = norm(mute);
        if (!currentApi) return;
        applySynthTrackMode();
        reapplyJamTrackView();
    },
    pause() {
        if (!currentApi || !synthPlayerState.isPlaying) return;
        pauseSynthPlayer();
    },
    setSpeed(speed) {
        setPlaybackSpeedLocal(speed);
    },
    /** Temporarily scale playback speed for gentle drift correction (does not touch UI state). */
    nudgeSpeed(factor) {
        if (!currentApi) return;
        try {
            currentApi.playbackSpeed = synthPlayerState.playbackSpeed * factor;
        } catch (e) {
            console.error('[Jam] nudge error:', e);
        }
    },
    setLoop({ enabled, startMeasure, endMeasure }) {
        synthPlayerState.loopEnabled = Boolean(enabled);
        const count = Math.max(1, currentScore?.masterBars?.length || 1);
        synthPlayerState.loopStartMeasure = Math.min(count, Math.max(1, startMeasure || 1));
        synthPlayerState.loopEndMeasure = Math.min(count, Math.max(1, endMeasure || count));
        applyLoopSettings();
        updateSynthUI();
    },
    setMetronome(enabled) {
        if (synthPlayerState.metronomeEnabled !== Boolean(enabled)) toggleMetronome(Boolean(enabled));
    },
    setCountIn(enabled) {
        const target = normalizeCountInMode(enabled);
        if (synthPlayerState.countInMode !== target) toggleCountIn(target);
    }
};
