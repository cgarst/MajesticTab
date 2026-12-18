// androidMediaSession.js
// The Android counterpart of the iOS lock screen entry. Android's WebView does not turn navigator.mediaSession into a
// notification, so the app's own service (MediaPlaybackService.kt) shows one through window.AndroidMediaSession and
// sends the buttons back to window.__onAndroidMediaAction. This file only talks to that bridge; what to show, and
// when, is decided in iosAudioUnlock.js, which already does it for iOS.

let handler = null;
let last = null;   // what the notification was last told: { key, playing, positionMs, rate, at }

// The notification carries on from the position it is given, so it is re-sent only when it has drifted this far
// (a seek, a speed change) and not once a second.
const DRIFT_MS = 1500;

function bridge() {
    const api = globalThis.window?.AndroidMediaSession;
    return api && typeof api.update === 'function' ? api : null;
}

export function isAndroidMediaAvailable() {
    const api = bridge();
    try { return Boolean(api && (typeof api.isAvailable !== 'function' || api.isAvailable())); } catch { return false; }
}

/** fn(action, value): 'play' | 'pause' | 'seekBy' (seconds, signed) | 'seekTo' (seconds). */
export function setAndroidMediaHandler(fn) {
    handler = typeof fn === 'function' ? fn : null;
    const win = globalThis.window;
    if (win) {
        win.__onAndroidMediaAction = (action, value) => {
            try { handler?.(String(action), Number(value)); } catch (e) { console.error('[Android media] button error:', e); }
        };
    }
}

/**
 * Show or update the entry. info: { title, artist, album, cover, playing, positionSec, durationSec, rate }.
 */
export function updateAndroidMedia(info) {
    const api = bridge();
    if (!api) return;
    const positionMs = Math.max(0, Math.round((info.positionSec || 0) * 1000));
    const durationMs = Math.max(0, Math.round((info.durationSec || 0) * 1000));
    const rate = info.rate > 0 ? info.rate : 1;
    const key = [info.title, info.artist, info.album, info.cover, durationMs, rate, info.playing].join('\n');
    const now = performance.now();
    if (last && last.key === key) {
        const expected = last.positionMs + (last.playing ? (now - last.at) * last.rate : 0);
        if (Math.abs(expected - positionMs) < (last.playing ? DRIFT_MS : 250)) return;
    }
    last = { key, playing: Boolean(info.playing), positionMs, rate, at: now };
    try {
        api.update(info.title || 'MajesticTab', info.artist || '', info.album || '', info.cover || '',
            Boolean(info.playing), positionMs, durationMs, rate);
    } catch (e) { console.error('[Android media] update failed:', e); }
}

/** Take the entry away. */
export function releaseAndroidMedia() {
    last = null;
    try { bridge()?.release?.(); } catch { /* the entry is already gone */ }
}
