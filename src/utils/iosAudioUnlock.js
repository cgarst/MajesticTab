// iosAudioUnlock.js
// Provides audio session management and Web Audio routing workarounds for iOS Safari / PWA.
// On iOS, the hardware silent/ringer switch silences Web Audio API (AudioContext) by default.
// Setting navigator.audioSession.type = 'playback' (Safari 16.4+) and playing an HTML5
// silent audio channel routes Web Audio through the media playback channel (AVAudioSessionCategoryPlayback),
// allowing soundfont synthesizer playback to be heard when the iPhone is in silent mode.
// What the platform's media controls show and do (lock screen, Control Center, Now Playing, the Android notification)
// is mediaControls.js; this file only offers it the silent channel.

// One second of silence as a WAV, built on first use. An MP3 data URI of the same silence never loads in the Mac app's
// WebKit (readyState stays 1 and play() never settles), which leaves the platform's Now Playing without a playing media.
let silentSource = '';
function getSilentSource() {
    if (silentSource) return silentSource;
    const rate = 8000, bytes = new Uint8Array(44 + rate * 2);
    const view = new DataView(bytes.buffer);
    const text = (at, str) => { for (let i = 0; i < str.length; i++) view.setUint8(at + i, str.charCodeAt(i)); };
    text(0, 'RIFF'); view.setUint32(4, 36 + rate * 2, true); text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, rate * 2, true);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x2000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
    silentSource = 'data:audio/wav;base64,' + btoa(binary);
    return silentSource;
}


let silentAudioEl = null;
let isAudioUnlocked = false;
let playbackActive = false;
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

/**
 * The desktop app on a Mac. Its WebKit hands navigator.mediaSession to the system Now Playing widget and the media
 * keys, so it takes the same silent channel and buttons as iOS (no silent switch or lock screen to deal with).
 */
export function isMacApp() {
    if (typeof window === 'undefined' || !window.__TAURI__) return false;
    return /Mac/i.test(navigator.platform || '') && !isIOSDevice();
}

/** Where a silent element keeps the system's Now Playing entry alive for the Synth. */
export function usesSilentChannel() {
    return isIOSDevice() || Boolean(window.navigator?.standalone) || isMacApp();
}

const captureOwners = new Set(); // the tuner and NAM Rig
let captureActive = false;

/**
 * Set navigator.audioSession.type to 'playback' so Web Audio bypasses the iOS silent switch.
 * Call it only when something is about to sound: in 'playback' a running AudioContext is enough for iOS to show
 * the app on its media controls. Must be called within or following user gesture activation. While microphone capture is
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
 * Switch the audio session for capture (the tuner, NAM Rig) and back to playback once neither wants it.
 */
export function setAudioSessionCapture(active, owner = 'tuner') {
    if (active) captureOwners.add(owner);
    else captureOwners.delete(owner);
    captureActive = captureOwners.size > 0;
    if (captureActive || playbackActive) configureAudioSession();
    else releaseAudioSession();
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
        audio.src = getSilentSource();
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
        for (const type of ['play', 'playing', 'pause', 'loadedmetadata', 'seeked', 'ended']) audio.addEventListener(type, (e) => silentListener?.(e));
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
            if (captureActive || playbackActive) configureAudioSession();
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
        if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && playbackActive) {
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
    await Promise.race([resumeTrackedAudioContexts(), new Promise(r => setTimeout(r, waitMs))]);
    if (areTrackedAudioContextsRunning()) return true;
    await new Promise(r => setTimeout(r, waitMs));
    return areTrackedAudioContextsRunning();
}

// The silent channel: an inaudible looping element. Web Audio has no media element of its own, so this one holds the
// page's audio session and, for the synth, the platform's Now Playing entry (what that entry shows is mediaControls.js).
let silentListener = null;

/** The element is created once per session; fn(event) hears its play, pause and load events. */
export function onSilentChannelEvent(fn) {
    silentListener = fn;
}

export function isSilentChannelElement(el) {
    return Boolean(el) && el === silentAudioEl;
}

/** The element holds its source, which is what keeps an entry on the platform's controls. */
export function hasSilentChannelEntry() {
    return Boolean(silentAudioEl && silentAudioEl.getAttribute('src'));
}

export function isSilentChannelPlaying() {
    return Boolean(silentAudioEl && !silentAudioEl.paused);
}

/** Play it, audibly as far as the session goes (muted only for the first-tap unlock). */
export function startSilentChannel() {
    let audio = getOrCreateSilentAudio();
    if (audio && (audio.error || audio.ended)) {
        resetIOSAudioSession();
        audio = getOrCreateSilentAudio();
    }
    if (!audio) return;
    audio.muted = false;
    if (!audio.getAttribute('src')) audio.src = getSilentSource();
    if (audio.paused) audio.play()?.catch?.(() => {}); // an autoplay rejection means no gesture yet
}

/** Pause it; it keeps its source, so the entry stays. */
export function pauseSilentChannel() {
    try { silentAudioEl?.pause(); } catch (e) {}
}

/** Pause it and empty it, which takes the entry away. The element stays in the page (a gesture already unlocked it). */
export function stopSilentChannel() {
    if (!silentAudioEl) return;
    try { silentAudioEl.pause(); } catch (e) {}
    if (silentAudioEl.getAttribute('src')) {
        silentAudioEl.removeAttribute('src');
        try { silentAudioEl.load(); } catch (e) {}
    }
}

/** Whether a sound is playing on the platform's controls (set by mediaControls.js); the contexts are kept running meanwhile. */
export function setPlaybackActive(active) {
    playbackActive = Boolean(active);
}

export function isPlaybackActive() { return playbackActive; }

/**
 * Emptying the elements is not enough: while the page's audio session stays 'playback' (and an AudioContext keeps it
 * active) iOS keeps the app as the Now Playing app. Handing the session back to 'auto' lets the entry go. Every play
 * path calls configureAudioSession again (showPlaying in mediaControls.js, its media element play wrapper, the previews).
 */
export function releaseAudioSession() {
    if (captureActive || !usesSilentChannel() || isMacApp()) return;
    if (typeof navigator === 'undefined' || !('audioSession' in navigator)) return;
    try { if (navigator.audioSession.type !== 'auto') navigator.audioSession.type = 'auto'; } catch (e) {}
}

/**
 * Warm up audio session on first user gesture. The silent element is unlocked muted: a muted element never gets an
 * entry on the platform's controls, an audible one does the moment it plays.
 */
function handleFirstUserGesture() {
    resumeTrackedAudioContexts();

    if (!isAudioUnlocked && usesSilentChannel()) {
        isAudioUnlocked = true;
        const audio = getOrCreateSilentAudio();
        if (audio && audio.paused) {
            if (!playbackActive) audio.muted = true;
            const promise = audio.play();
            if (promise && typeof promise.then === 'function') {
                promise.then(() => {
                    if (!playbackActive) {
                        stopSilentChannel();
                        releaseAudioSession();
                    }
                }).catch(() => {});
            }
        }
    }
}

/**
 * Global initialization of iOS Audio unlock handling.
 */
let audioUnlockInitialized = false;

export function initIOSAudioUnlock() {
    if (typeof window === 'undefined' || audioUnlockInitialized) return;
    audioUnlockInitialized = true;

    // Wrap AudioContext to automatically catch instances created by AlphaTab
    const NativeAudioContext = window.AudioContext || window.webkitAudioContext;
    if (NativeAudioContext) {
        const WrappedAudioContext = function(...args) {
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
        if (playbackActive) configureAudioSession();
        resumeTrackedAudioContexts();
    };
    window.addEventListener('pageshow', onReturn);
    window.addEventListener('focus', onReturn);

    // Back in the app the session is rebuilt (iOS leaves it stale after the background); what the platform's controls
    // show again is mediaControls.js, whose listener runs after this one.
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        resetIOSAudioSession();
        resumeTrackedAudioContexts();
    });
}
