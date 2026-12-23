// mediaControls.js
// The platform's media controls for whatever the app plays: the lock screen and Control Center on iOS, Now Playing and
// the media keys on the Mac, the media notification on Android. One place answers three questions for every sound:
//   what shows     the open song, its bar and times (setNowPlayingProvider, setPosition)
//   what presses   the play, pause, 10 second and scrubber buttons (registerSoundControls)
//   when it goes   only while a sound plays, held 30 seconds after a pause from the background, and closed
//                  whenever the app is backgrounded or closed with nothing playing
//
// A sound tells this module two things, showPlaying(kind) and showPaused(kind), plus releaseMediaEntry() when it is
// gone for good. What keeps the entry alive depends on how the sound plays, not on what it is:
//   a media element is playing (an Original audio file, a stem file)   that element holds it
//   otherwise (the synth, decoded or mixed recordings: Web Audio)      a silent element (iosAudioUnlock.js) holds it
// Two candidates would be one too many: the silent element's own clip is a second long, and the platform shows it.
// YouTube: the iframe's own player holds its entry on iOS (soundPlayer.js empties it when idle); the Mac's native
// view and the buttons of every platform reach the same controls through pressMediaButton.
//
// What is not here: the audio session, the AudioContexts and the silent switch (iosAudioUnlock.js).
//
// Backends: Android has a notification of its own (androidMediaSession.js); iOS and the Mac use navigator.mediaSession.

import {
    isMacApp, usesSilentChannel, configureAudioSession, resumeTrackedAudioContexts, releaseAudioSession,
    setPlaybackActive, isPlaybackActive, startSilentChannel, pauseSilentChannel, stopSilentChannel,
    hasSilentChannelEntry, isSilentChannelPlaying, isSilentChannelElement, onSilentChannelEvent,
} from './iosAudioUnlock.js';
import { artSource } from '../instances.js';
import { isAndroidMediaAvailable, setAndroidMediaHandler, updateAndroidMedia, releaseAndroidMedia } from './androidMediaSession.js';
import { maybePromptNotificationPermission } from './notificationPermission.js';

// Paused from the background, the entry stays this long, so its Play button works, then goes.
const HOLD_MS = 30 * 1000;

let entry = null;        // { kind, playing } while an entry is on show
let holdTimer = null;    // the pause is being held
let holding = false;

// ---------------------------------------------------------------------------------------------------------------------
// What presses: the controls each sound registers

const controls = { synth: null, recording: null };

/**
 * Give the buttons something to call. kind is 'synth' or 'recording'; controls: { play, pause, seekBy(seconds), seekTo(seconds) }.
 * A recording also gives isActive(): while it is true (a recording plays, or is the sound the open song uses) it gets
 * the presses, otherwise the synth does.
 */
export function registerSoundControls(kind, soundControls) {
    controls[kind] = soundControls;
}

/** The sound the platform's controls belong to: a recording while it is the active one, otherwise the synth. */
function activeKind() {
    return controls.recording?.isActive?.() ? 'recording' : 'synth';
}

/** A press from a platform control: the buttons, the notification, the Mac's native YouTube view. */
export function pressMediaButton(name, ...args) {
    return controls[activeKind()]?.[name]?.(...args);
}

// ---------------------------------------------------------------------------------------------------------------------
// What shows: the song

let nowPlayingProvider = null;
let describedKey = '';

/** Where the song comes from: fn() returns { title, artist, album, coverUrl } for the open song. */
export function setNowPlayingProvider(fn) {
    nowPlayingProvider = typeof fn === 'function' ? fn : null;
}

/** The open song as the platform shows it: { title, artist, album, cover }. */
function readNowPlaying() {
    let info = {};
    try { info = nowPlayingProvider?.() || {}; } catch (e) {}
    return {
        title: info.title || 'MajesticTab',
        artist: info.artist || '',
        album: info.album || '',
        cover: typeof info.coverUrl === 'string' && /^(https?:|data:)/.test(info.coverUrl) ? artSource(info.coverUrl) : '',
    };
}

/** Describe the open song, or name the app when none is open, so the entry never shows the page host ("localhost"). */
function describe() {
    try {
        if (typeof MediaMetadata === 'undefined' || !navigator.mediaSession) return;
        const { title, artist, album, cover } = readNowPlaying();
        const key = [title, artist, album, cover].join('\n');
        if (navigator.mediaSession.metadata && key === describedKey) return;
        describedKey = key;
        navigator.mediaSession.metadata = new MediaMetadata({
            title, artist, album,
            artwork: cover ? [{ src: cover, sizes: '250x250' }] : [],
        });
    } catch (e) {}
}

function bindButtons(on, state = 'playing') {
    try {
        const ms = navigator.mediaSession;
        if (!ms) return;
        ms.setActionHandler('play', on ? () => pressMediaButton('play') : null);
        ms.setActionHandler('pause', on ? () => pressMediaButton('pause') : null);
        ms.setActionHandler('seekbackward', on ? (d) => pressMediaButton('seekBy', -(d?.seekOffset || 10)) : null);
        ms.setActionHandler('seekforward', on ? (d) => pressMediaButton('seekBy', d?.seekOffset || 10) : null);
        ms.setActionHandler('seekto', on ? (d) => { if (Number.isFinite(d?.seekTime)) pressMediaButton('seekTo', d.seekTime); } : null);
        ms.playbackState = on ? state : 'none';
        if (!on) ms.setPositionState();
    } catch (e) {}
}

// ---------------------------------------------------------------------------------------------------------------------
// What shows: the position

let lastPosition = null;   // { duration, position, rate, at } in seconds
let androidShown = false;
let androidPos = { duration: 0, position: 0, rate: 1 };

/** The entry exists on the web backends: a recording's own element, or the silent element. */
function entryOnShow() {
    return Boolean(entry && (entry.holder === 'element' || hasSilentChannelEntry()));
}

/**
 * Tell the platform where the song is, in seconds, so it draws the bar and both times. The synth is Web Audio, so
 * without this iOS reads the silent element's own clip instead. The platform carries on from this by itself while it plays.
 */
export function setPosition(kind, durationSec, positionSec, rate = 1) {
    try {
        // With a recording playing the synth runs along as its clock, with a song length of its own: only the sound the
        // buttons belong to may write the time, or the bar and the times jump between the two.
        if (kind !== activeKind()) return;
        if (!(durationSec > 0) || !Number.isFinite(durationSec)) return;
        const position = Math.min(Math.max(0, positionSec || 0), durationSec);
        if (isAndroidMediaAvailable()) {
            androidPos = { duration: durationSec, position, rate: rate > 0 ? rate : 1 };
            if (androidShown) pushAndroid(Boolean(entry?.playing));
            return;
        }
        if (!navigator.mediaSession?.setPositionState || !entryOnShow()) return;
        lastPosition = { duration: durationSec, position, rate: rate > 0 ? rate : 1, at: performance.now() };
        applyPosition();
    } catch (e) {}
}

// The silent element has a clip of its own, and iOS goes back to its 0:00 whenever that element plays, pauses, loops or
// loads, a moment after the page wrote the real position. So the last position is kept and written again after each.
function applyPosition() {
    try {
        if (!lastPosition || !navigator.mediaSession?.setPositionState || !entryOnShow()) return;
        const { duration, position, rate, at } = lastPosition;
        const now = entry.playing ? position + ((performance.now() - at) / 1000) * rate : position;
        navigator.mediaSession.setPositionState({ duration, position: Math.min(Math.max(0, now), duration), playbackRate: rate });
    } catch (e) {}
}

function pushAndroid(playing) {
    androidShown = true;
    updateAndroidMedia({ ...readNowPlaying(), playing, positionSec: androidPos.position, durationSec: androidPos.duration, rate: androidPos.rate });
}

// ---------------------------------------------------------------------------------------------------------------------
// When it shows and goes

function clearHold() {
    holding = false;
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
}

/** A sound plays: show the entry with its buttons. */
export function showPlaying(kind = 'synth') {
    setPlaybackActive(true);
    clearHold();
    configureAudioSession();
    resumeTrackedAudioContexts();
    entry = { kind, playing: true, holder: anyMediaPlaying() ? 'element' : 'silent' };
    if (isAndroidMediaAvailable()) {
        // Android has no silent element to keep: its own service shows the entry
        if (!androidShown) maybePromptNotificationPermission(globalThis.window?.AndroidBackgroundTasks);
        pushAndroid(true);
        return;
    }
    if (!usesSilentChannel()) return;
    describe();
    bindButtons(true);
    if (entry.holder === 'element') {
        // A silent element beside the playing one would be a second candidate, and it reads 0:00
        pauseSilentChannel();
    } else {
        startSilentChannel();
    }
}

/**
 * A sound paused. In the foreground the entry is not on screen, so it waits for the app to be backgrounded (which
 * releases it). Paused from the background (a button on the lock screen) it keeps its Play button a while, then goes.
 */
export function showPaused(kind = 'synth') {
    setPlaybackActive(false);
    clearHold();
    if (entry) entry.playing = false;
    if (isAndroidMediaAvailable()) {
        if (androidShown && document.hidden) {
            holding = true;
            pushAndroid(false);
            holdTimer = setTimeout(releaseIfIdle, HOLD_MS);
        } else {
            release();
        }
        return;
    }
    const own = entry?.kind === kind && entry.holder === 'element';
    // Nothing on show (a pause reported for a sound that never started): there is nothing to hold
    if (!entry || (!own && !hasSilentChannelEntry())) { release(); return; }
    holding = true;
    // The controls follow the element itself: while the silent one plays they take the app for playing, so their Play
    // button presses Pause. Paused, it still holds its source, which keeps the entry.
    if (!own) pauseSilentChannel();
    describe();
    bindButtons(true, 'paused');
    // A Mac window is never suspended in the background, so it lets go after the same time wherever it is
    if (document.hidden || isMacApp()) holdTimer = setTimeout(releaseIfIdle, HOLD_MS);
}

/**
 * The sound is gone for good (its player was torn down, or the song was left for the library): no entry, no hold, and
 * every paused media element gives up its source too, since on iOS each keeps an entry of its own. A sound that plays
 * is left alone; an emptied element gets its source back when it plays again.
 */
export function releaseMediaEntry() {
    setPlaybackActive(false);
    clearHold();
    release();
    if (!anyMediaPlaying()) {
        releaseIdleMedia();
        releaseAudioSession();   // or the next song's synth, warming up, would put the app straight back on the controls
    }
}

function release() {
    clearHold();
    entry = null;
    if (androidShown) {
        androidShown = false;
        releaseAndroidMedia();
    }
    bindButtons(false);
    stopSilentChannel();
    // The name stays set: an entry that outlives the release would fall back to the page host ("localhost").
    describe();
}

/** Nothing is playing: the platform has no reason to show the app, so every entry goes. */
function releaseIfIdle() {
    if (isPlaybackActive() || anyMediaPlaying()) return;
    release();
    releaseIdleMedia();
    releaseAudioSession();
}

// ---------------------------------------------------------------------------------------------------------------------
// Every other <audio>/<video> element the app plays (Original audio, stems): iOS gives each its own entry and keeps it
// after a pause, even after the app is closed. While the app is in the background and an element is paused its source
// is taken away (which drops the entry) and given back when the app returns or the element plays again.

const mediaRefs = new Set();       // WeakRef<HTMLMediaElement>, every element that has played
const releasedMedia = new Map();   // element -> { src, time, rate } while its source is taken away
let mediaTracking = false;
let idleTimer = null;

function liveMediaElements() {
    const out = [];
    for (const ref of mediaRefs) {
        const el = ref.deref();
        if (!el) mediaRefs.delete(ref); else out.push(el);
    }
    return out;
}

function trackMediaElement(el) {
    if (isSilentChannelElement(el)) return;
    for (const ref of mediaRefs) if (ref.deref() === el) return;
    mediaRefs.add(new WeakRef(el));
    el.addEventListener('pause', () => { if (document.hidden) scheduleIdleRelease(); });
}

function anyMediaPlaying() {
    return liveMediaElements().some((el) => !el.paused && !el.ended && !releasedMedia.has(el));
}

function restoreMediaElement(el) {
    const saved = releasedMedia.get(el);
    if (!saved) return false;
    releasedMedia.delete(el);
    el.setAttribute('src', saved.src);
    const apply = () => {
        try { el.playbackRate = saved.rate; } catch (e) {}
        try { if (saved.time > 0) el.currentTime = saved.time; } catch (e) {}
    };
    apply(); // load() resets the rate, so it is also set once the file is known
    el.addEventListener('loadedmetadata', apply, { once: true });
    return true;
}

function restoreReleasedMedia() {
    for (const el of [...releasedMedia.keys()]) restoreMediaElement(el);
}

function releaseIdleMedia() {
    for (const el of liveMediaElements()) {
        // The AirPlay cast video (castAirPlay.js) is the stream the receiver pulls: emptying it would end the cast
        if (el.id === 'airplayVideo') continue;
        if (releasedMedia.has(el) || !el.paused || !el.getAttribute('src')) continue;
        releasedMedia.set(el, { src: el.getAttribute('src'), time: el.currentTime, rate: el.playbackRate });
        try { Element.prototype.removeAttribute.call(el, 'src'); el.load(); } catch (e) {}
    }
}

function scheduleIdleRelease() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { idleTimer = null; releaseIfIdle(); }, HOLD_MS);
}

function installMediaTracking() {
    if (mediaTracking || typeof HTMLMediaElement === 'undefined') return;
    mediaTracking = true;
    const nativePlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
        trackMediaElement(this);
        // Not for the silent element's muted unlock on the first tap: nothing sounds yet
        if (!this.muted) configureAudioSession();
        if (releasedMedia.has(this)) {
            // Played while its source was away (from the lock screen): give it back, then start once it can
            restoreMediaElement(this);
            return new Promise((resolve, reject) => {
                const go = () => nativePlay.apply(this, args).then(resolve, reject);
                if (this.readyState >= 1) go(); else this.addEventListener('loadedmetadata', go, { once: true });
            });
        }
        return nativePlay.apply(this, args);
    };
    const nativeRemove = HTMLMediaElement.prototype.removeAttribute;
    HTMLMediaElement.prototype.removeAttribute = function (name) {
        // A source being torn down for good: do not bring it back
        if (String(name).toLowerCase() === 'src') releasedMedia.delete(this);
        return nativeRemove.call(this, name);
    };
}

// ---------------------------------------------------------------------------------------------------------------------

let initialized = false;

/** Call once at start, after initIOSAudioUnlock (its own listeners must run first when the app returns). */
export function initMediaControls() {
    if (typeof window === 'undefined' || initialized) return;
    initialized = true;

    // Name the player before any element (silent channel, Original audio, stems) can start: the platform shows the
    // page host otherwise. Elements created later inherit it.
    describe();
    if (usesSilentChannel()) installMediaTracking();
    if (isAndroidMediaAvailable()) {
        // The notification's buttons press the same controls as the iOS lock screen's
        setAndroidMediaHandler((action, value) => {
            if (action === 'play' || action === 'pause') pressMediaButton(action);
            else if ((action === 'seekBy' || action === 'seekTo') && Number.isFinite(value)) pressMediaButton(action, value);
        });
    }
    onSilentChannelEvent(() => { setTimeout(applyPosition, 0); setTimeout(applyPosition, 300); });

    // The first tap: the song may be open by now
    window.addEventListener('pointerdown', describe, { capture: true, passive: true, once: true });

    window.addEventListener('pageshow', restoreReleasedMedia);
    // The app is closing (or entering the back/forward cache): nothing may be left on the lock screen
    window.addEventListener('pagehide', releaseIfIdle);
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            // Backgrounded with nothing playing: close every entry now
            if (!isPlaybackActive() && isSilentChannelPlaying()) pauseSilentChannel();
            releaseIfIdle();
        } else {
            // Back in the app a held entry is not needed. The audio session was just rebuilt (iosAudioUnlock.js): a
            // sound that plays gets its entry back.
            if (holding) release();
            restoreReleasedMedia();
            if (entry?.playing) showPlaying(entry.kind);
        }
    });
}
