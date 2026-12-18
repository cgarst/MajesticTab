// iosAudioUnlock.js
// Provides audio session management and Web Audio routing workarounds for iOS Safari / PWA.
// On iOS, the hardware silent/ringer switch silences Web Audio API (AudioContext) by default.
// Setting navigator.audioSession.type = 'playback' (Safari 16.4+) and playing an HTML5
// silent audio channel routes Web Audio through the media playback channel (AVAudioSessionCategoryPlayback),
// allowing soundfont synthesizer playback to be heard when the iPhone is in silent mode.

const SILENT_MP3 = 'data:audio/mpeg;base64,//uQxAAAAAAAAAAAAAAAAAAAAAAAWGluZwAAAA8AAAACAAACcQCAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA//////////////////////////////////////////////////////////////////8AAABhTEFNRTMuMTAwA8MAAAAAAAAAABQgJAUHQQAB9AAAAnGMHkkIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//sQxAADgnABGiAAQBCqgCRMAAgEAH/////////////////7+n/9FTuQsQH//////2NG0jWUGlio5gLQTOtIoeR2WX////X4s9Atb/JRVCbBUpeRUq///////////////////9RUi0f2jn/+xDECgPCjAEQAABN4AAANIAAAAQVTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==';

let silentAudioEl = null;
let isAudioUnlocked = false;
let isPlaybackActive = false;
const trackedAudioContexts = new Set();

// The synth's own AudioContext(s): the ones AlphaTab opens while the player is being built. The metronome, click
// and preview contexts are tracked too, but only these decide whether Synth playback can work.
const synthContexts = new Set();
// Synth contexts that reached 'running' at least once: only one of those can have been killed by iOS. A context that
// closes without ever running is AlphaTab's own throwaway at setup, not a dead synth.
const synthRan = new WeakSet();
const synthStateListeners = new Set();
let synthCaptureUntil = 0;


/**
 * Detect if running on an iOS device (iPhone, iPad, iPod, or iPadOS with desktop Safari UA).
 */
export function isIOSDevice() {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const platform = navigator.platform || '';
    return (
        /iPad|iPhone|iPod/.test(ua) ||
        (/MacIntel/.test(platform) && navigator.maxTouchPoints > 1) ||
        (ua.includes('Macintosh') && navigator.maxTouchPoints > 1)
    );
}

let captureActive = false;

/**
 * Set navigator.audioSession.type to 'playback' so Web Audio bypasses the iOS silent switch.
 * Must be called within or following user gesture activation. While microphone capture is
 * active the session stays 'play-and-record', since WebKit rejects capture under 'playback'.
 */
export function configureAudioSession() {
    if (typeof navigator !== 'undefined' && 'audioSession' in navigator) {
        const type = captureActive ? 'play-and-record' : 'playback';
        try {
            if (navigator.audioSession.type !== type) {
                navigator.audioSession.type = type;
            }
        } catch (e) {
            // Silently ignore if not supported or temporarily blocked
        }
    }
}

/**
 * Switch the audio session for microphone capture (tuner) and back to playback afterwards.
 */
export function setAudioSessionCapture(active) {
    captureActive = active;
    configureAudioSession();
}

/**
 * Lazily creates and returns the hidden silent audio element.
 */
function getOrCreateSilentAudio() {
    if (!silentAudioEl && typeof document !== 'undefined') {
        const audio = document.createElement('audio');
        audio.setAttribute('x-webkit-airplay', 'deny');
        audio.setAttribute('playsinline', '');
        audio.setAttribute('webkit-playsinline', '');
        audio.disableRemotePlayback = true;
        audio.preload = 'auto';
        audio.loop = true;
        audio.src = SILENT_MP3;
        audio.volume = 0.01;
        audio.style.position = 'fixed';
        audio.style.width = '1px';
        audio.style.height = '1px';
        audio.style.opacity = '0';
        audio.style.pointerEvents = 'none';
        audio.style.bottom = '0';
        audio.style.left = '0';
        (document.body || document.documentElement).appendChild(audio);
        silentAudioEl = audio;
    }
    return silentAudioEl;
}

/**
 * Rebuild the iOS audio session state after returning from the background. iOS leaves the
 * hidden silent <audio> element and the session category in a stale state after an interruption,
 * which makes later synth playback start for a moment and then stall (even for newly opened tabs).
 */
export function resetIOSAudioSession() {
    if (silentAudioEl) {
        try { silentAudioEl.pause(); } catch (e) {}
        silentAudioEl.removeAttribute('src');
        try { silentAudioEl.load(); } catch (e) {}
        silentAudioEl.remove();
        silentAudioEl = null;
    }
    for (const ctx of trackedAudioContexts) {
        if (!ctx || ctx.state === 'closed') trackedAudioContexts.delete(ctx);
    }
    if (typeof navigator !== 'undefined' && 'audioSession' in navigator) {
        try {
            navigator.audioSession.type = 'auto';
            navigator.audioSession.type = captureActive ? 'play-and-record' : 'playback';
        } catch (e) {}
    }
}

/**
 * Register an AudioContext to ensure it is resumed and configured properly.
 */
export function registerAudioContext(ctx) {
    if (!ctx || trackedAudioContexts.has(ctx)) return;
    trackedAudioContexts.add(ctx);

    ctx.addEventListener('statechange', () => {
        if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && isPlaybackActive) {
            ctx.resume().catch(() => {});
        }
    });
}

/**
 * Resume all tracked AudioContexts if they are in suspended state.
 */
export function resumeTrackedAudioContexts() {
    const pending = [];
    for (const ctx of trackedAudioContexts) {
        // iOS reports 'interrupted' after the app was backgrounded or a call/Siri took the session
        if (ctx && (ctx.state === 'suspended' || ctx.state === 'interrupted')) {
            pending.push(ctx.resume().catch(() => {}));
        }
    }
    return Promise.all(pending);
}

/**
 * An AudioContext the app already owns (synth, metronome), or null. Short previews reuse it instead of
 * opening one more context, which on iOS can interrupt the Original audio element.
 */
export function getTrackedAudioContext() {
    for (const ctx of trackedAudioContexts) {
        if (ctx && ctx.state !== 'closed') return ctx;
    }
    return null;
}

/**
 * True when every tracked AudioContext is running (or none exist).
 */
export function areTrackedAudioContextsRunning() {
    let live = 0;
    let closed = 0;
    for (const ctx of trackedAudioContexts) {
        if (!ctx) continue;
        if (ctx.state === 'closed') { closed++; continue; }
        live++;
        if (ctx.state !== 'running') return false;
    }
    // iOS can close the synth's context while the app is away; nothing live then means audio is dead
    return !(closed > 0 && live === 0);
}

/**
 * Call just before AlphaTab's player is built: AudioContexts created in the next few seconds (or until
 * endSynthContextCapture) are the synth's own.
 */
export function beginSynthContextCapture(holdMs = 6000) {
    synthCaptureUntil = Date.now() + holdMs;
}

export function endSynthContextCapture() {
    synthCaptureUntil = 0;
}

function tagSynthContext(ctx) {
    if (!ctx || synthContexts.has(ctx)) return;
    synthContexts.add(ctx);
    // 'closed' and 'interrupted' are reported the moment they happen, even while the app is in the background
    ctx.addEventListener('statechange', () => {
        if (ctx.state === 'running') synthRan.add(ctx);
        for (const fn of synthStateListeners) {
            try { fn(ctx.state, ctx); } catch (_) { /* a listener must not break the others */ }
        }
    });
}

/** Forget the synth's contexts (the player was destroyed; the next one opens its own). */
export function forgetSynthContexts() {
    for (const ctx of synthContexts) {
        trackedAudioContexts.delete(ctx);
    }
    synthContexts.clear();
}

/** Listen for state changes of the synth's context: fn(state, ctx). Returns an unsubscribe function. */
export function onSynthContextState(fn) {
    synthStateListeners.add(fn);
    return () => synthStateListeners.delete(fn);
}

/**
 * True when every context the synth opened is closed (iOS does this to a long-backgrounded page): none can run again.
 * AlphaTab opens and closes a throwaway context of its own while it sets up, so one closed context is not enough.
 */
export function isSynthContextDead() {
    let any = false;
    for (const ctx of synthContexts) {
        if (!ctx) continue;
        if (ctx.state === 'running') synthRan.add(ctx);
        if (ctx.state !== 'closed') return false;
        if (synthRan.has(ctx)) any = true;
    }
    return any;
}

/**
 * Resume tracked contexts and wait briefly for them to report running. Resolves false when a
 * context stays suspended/interrupted (iOS needs a user gesture) so the caller can rebuild.
 */
export async function recoverAudioContexts(waitMs = 400) {
    configureAudioSession();
    await Promise.race([resumeTrackedAudioContexts(), new Promise(r => setTimeout(r, waitMs))]);
    if (areTrackedAudioContextsRunning()) return true;
    await new Promise(r => setTimeout(r, waitMs));
    return areTrackedAudioContextsRunning();
}

/**
 * Start the silent audio channel and configure audio session for active synth playback.
 * Called when synth playback starts.
 */
export function enableIOSAudioPlayback() {
    isPlaybackActive = true;
    clearLinger();
    configureAudioSession();
    resumeTrackedAudioContexts();

    // Start silent audio on iOS (or standalone PWA)
    if (isIOSDevice() || window.navigator?.standalone) {
        let audio = getOrCreateSilentAudio();
        if (audio && (audio.error || audio.ended)) {
            resetIOSAudioSession();
            audio = getOrCreateSilentAudio();
        }
        if (audio && !audio.getAttribute('src')) {
            audio.src = SILENT_MP3;
        }
        setNowPlayingInfo();
        bindLockScreenButtons(true);
        if (audio && audio.paused) {
            const promise = audio.play();
            if (promise && typeof promise.catch === 'function') {
                promise.catch(() => {
                    // Suppress autoplay policy rejection if user gesture not yet recognized
                });
            }
        }
    }
}

/**
 * Pause the silent audio channel when synth playback stops or pauses.
 */
export function pauseIOSAudioPlayback({ linger = false } = {}) {
    isPlaybackActive = false;
    clearLinger();
    if (linger && silentAudioEl && silentAudioEl.getAttribute('src')) {
        // Keep the silent channel running (inaudible) so iOS keeps the entry and its Play button
        lingering = true;
        if (silentAudioEl.paused) silentAudioEl.play().catch(() => {});
        setNowPlayingInfo();
        bindLockScreenButtons(true, 'paused');
        lingerTimer = setTimeout(() => { if (!isPlaybackActive) releaseSilentAudio(); }, LINGER_MS);
        return;
    }
    releaseSilentAudio();
}

let lockScreenControls = null;

/**
 * Give the lock-screen / Control Center buttons something to call: { play, pause, seekBy(seconds), seekTo(seconds) }. The synth is Web Audio, so
 * those buttons only reach the silent element unless the page handles them.
 */
export function setLockScreenControls(controls) {
    lockScreenControls = controls;
}

// After a pause the entry stays for a while, still silent and paused, so the lock screen can resume the synth.
const LINGER_MS = 10 * 60 * 1000;
let lingering = false;
let lingerTimer = null;

function clearLinger() {
    lingering = false;
    if (lingerTimer) { clearTimeout(lingerTimer); lingerTimer = null; }
}

function bindLockScreenButtons(on, state = 'playing') {
    try {
        const ms = navigator.mediaSession;
        if (!ms) return;
        ms.setActionHandler('play', on ? () => lockScreenControls?.play?.() : null);
        ms.setActionHandler('pause', on ? () => lockScreenControls?.pause?.() : null);
        // The +/-10 s buttons and the scrubber
        ms.setActionHandler('seekbackward', on ? (d) => lockScreenControls?.seekBy?.(-(d?.seekOffset || 10)) : null);
        ms.setActionHandler('seekforward', on ? (d) => lockScreenControls?.seekBy?.(d?.seekOffset || 10) : null);
        ms.setActionHandler('seekto', on ? (d) => { if (Number.isFinite(d?.seekTime)) lockScreenControls?.seekTo?.(d.seekTime); } : null);
        ms.playbackState = on ? state : 'none';
        if (!on) ms.setPositionState();
    } catch (e) {}
}

/**
 * Tell the lock screen where the song is, in seconds, so it draws the bar and both times. The synth is Web Audio,
 * so without this iOS reads the silent element's own clip instead. iOS carries on from this by itself while it plays.
 */
export function setLockScreenPosition(durationSec, positionSec, rate = 1) {
    try {
        const ms = navigator.mediaSession;
        if (!ms || !ms.setPositionState || !(durationSec > 0) || !Number.isFinite(durationSec)) return;
        if (!silentAudioEl || !silentAudioEl.getAttribute('src')) return; // no entry on the lock screen to describe
        ms.setPositionState({
            duration: durationSec,
            position: Math.min(Math.max(0, positionSec || 0), durationSec),
            playbackRate: rate > 0 ? rate : 1,
        });
    } catch (e) {}
}

let nowPlayingProvider = null;
let nowPlayingKey = '';

/** Where the lock screen gets the song: fn() returns { title, artist, album, coverUrl } for the open song. */
export function setNowPlayingProvider(fn) {
    nowPlayingProvider = typeof fn === 'function' ? fn : null;
}

/**
 * Describe the open song to the lock screen / Control Center, or name the app when none is open, so it never shows the page host ("localhost").
 */
function setNowPlayingInfo() {
    try {
        if (typeof MediaMetadata === 'undefined' || !navigator.mediaSession) return;
        let info = {};
        try { info = nowPlayingProvider?.() || {}; } catch (e) {}
        const title = info.title || 'MajesticTab';
        const artist = info.artist || '';
        const album = info.album || '';
        const cover = typeof info.coverUrl === 'string' && /^(https?:|data:)/.test(info.coverUrl) ? info.coverUrl : '';
        const key = [title, artist, album, cover].join('\n');
        if (navigator.mediaSession.metadata && key === nowPlayingKey) return;
        nowPlayingKey = key;
        navigator.mediaSession.metadata = new MediaMetadata({
            title,
            artist,
            album,
            artwork: cover ? [{ src: cover, sizes: '250x250' }] : [],
        });
    } catch (e) {}
}

/**
 * Pause the silent element and empty it, which removes the Now Playing entry from the lock screen. The element
 * stays in the page (already unlocked by a gesture); enableIOSAudioPlayback gives it its source back.
 */
function releaseSilentAudio() {
    clearLinger();
    bindLockScreenButtons(false);
    if (!silentAudioEl) return;
    try { silentAudioEl.pause(); } catch (e) {}
    if (silentAudioEl.getAttribute('src')) {
        silentAudioEl.removeAttribute('src');
        try { silentAudioEl.load(); } catch (e) {}
    }
    // The name stays set: an entry that outlives the release would fall back to the page host ("localhost").
    setNowPlayingInfo();
}

/**
 * Warm up audio session on first user gesture.
 */
function handleFirstUserGesture() {
    configureAudioSession();
    resumeTrackedAudioContexts();

    if (!isAudioUnlocked && (isIOSDevice() || window.navigator?.standalone)) {
        isAudioUnlocked = true;
        setNowPlayingInfo();
        const audio = getOrCreateSilentAudio();
        if (audio && audio.paused) {
            const promise = audio.play();
            if (promise && typeof promise.then === 'function') {
                promise.then(() => {
                    // If synth is not actively playing, pause immediately so we don't display playback widgets
                    if (!isPlaybackActive) {
                        releaseSilentAudio();
                    }
                }).catch(() => {});
            }
        }
    }
}

/**
 * Global initialization of iOS Audio unlock handling.
 */
export function initIOSAudioUnlock() {
    if (typeof window === 'undefined') return;

    // Name the player before any element (silent channel, Original audio, stems) can start: lock screen and
    // Control Center show the page host otherwise. Playback elements created later inherit it.
    setNowPlayingInfo();

    // Wrap AudioContext to automatically catch instances created by AlphaTab
    const NativeAudioContext = window.AudioContext || window.webkitAudioContext;
    if (NativeAudioContext) {
        const WrappedAudioContext = function(...args) {
            configureAudioSession();
            const ctx = new NativeAudioContext(...args);
            registerAudioContext(ctx);
            if (Date.now() < synthCaptureUntil) tagSynthContext(ctx);
            return ctx;
        };
        WrappedAudioContext.prototype = NativeAudioContext.prototype;
        try {
            Object.defineProperty(WrappedAudioContext, 'name', { value: NativeAudioContext.name });
        } catch (e) {}

        if (window.AudioContext) window.AudioContext = WrappedAudioContext;
        if (window.webkitAudioContext) window.webkitAudioContext = WrappedAudioContext;
    }

    // Listen for user gestures to warm up and configure audioSession
    const gestureEvents = ['click', 'touchstart', 'touchend', 'pointerdown', 'keydown'];
    for (const evt of gestureEvents) {
        window.addEventListener(evt, handleFirstUserGesture, { capture: true, passive: true });
    }

    // Returning to the app (including from the back/forward cache) leaves contexts interrupted
    const onReturn = () => {
        if (document.hidden) return;
        configureAudioSession();
        resumeTrackedAudioContexts();
    };
    window.addEventListener('pageshow', onReturn);
    window.addEventListener('focus', onReturn);

    // Handle page visibility changes (pause silent audio in background, resume if playing in foreground)
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            if (lingering) return;
            if (silentAudioEl && !silentAudioEl.paused) {
                silentAudioEl.pause();
            }
            if (!isPlaybackActive) releaseSilentAudio();
        } else {
            // Back in the app the lock-screen entry is not needed
            if (lingering) releaseSilentAudio();
            resetIOSAudioSession();
            resumeTrackedAudioContexts();
            if (isPlaybackActive) enableIOSAudioPlayback();
        }
    });
}
