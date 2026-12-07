/**
 * Keeps the screen from dimming and locking while something plays, or while a Jam session is open.
 *
 * Each caller holds it under its own name, so one letting go leaves the others' hold. Three ways to ask, all of them
 * every time: the Screen Wake Lock (browsers and desktop shells), the window flag on Android, whose WebView has no wake
 * lock, and the idle timer on iOS (`keep_screen_awake`), where WKWebView's wake lock is unreliable.
 */

const POLL_MS = 1000;

const holders = new Set();
let applied = false;
let lock = null;
let requesting = false;

async function requestLock() {
    if (!applied || lock || requesting || document.visibilityState !== 'visible') return;
    requesting = true;
    try {
        const got = await navigator.wakeLock?.request('screen');
        if (!applied) await got?.release();
        else if (got) {
            lock = got;
            got.addEventListener?.('release', () => { if (lock === got) lock = null; });
        }
    } catch (_) { /* refused: low battery, or no permission in this shell */ }
    requesting = false;
}

function apply(on) {
    applied = on;
    window.AndroidImmersive?.setKeepScreenOn?.(on);
    window.__TAURI__?.core?.invoke?.('keep_screen_awake', { on })?.catch(() => {});
    if (on) {
        requestLock();
    } else if (lock) {
        lock.release().catch(() => {});
        lock = null;
    }
}

/** Hold (`on`) or let go of the screen under the name `reason`. */
export function setScreenAwake(reason, on) {
    if (on) holders.add(reason);
    else holders.delete(reason);
    if ((holders.size > 0) !== applied) apply(holders.size > 0);
}

/**
 * Holds the screen while `isPlaying()` is true. It is asked once a second rather than told by each transport, so a
 * source that stops without saying so cannot leave the screen on.
 */
export function initScreenAwake(isPlaying) {
    apply(holders.size > 0); // the native hold outlives a reload of the page
    // The browser drops its lock when the page is hidden
    document.addEventListener('visibilitychange', requestLock);
    setInterval(() => setScreenAwake('playback', Boolean(isPlaying())), POLL_MS);
}
