// libraryHere.js
// Does this device keep a library? The app always does. A web browser does only with the device-local flag `majestictab_browser_library`
// (decided 2026-11-28): without it a browser opens files directly and keeps nothing. The library screens, Setlists, Save to library, pins, adding
// recordings or sync points, backup, restore and sync are off. A pack opened from a file still plays what it carries (its recordings, videos and
// sync points). A library saved in the browser before stays in its storage, untouched and hidden, and comes back when the flag is turned on.
// The flag is a setting: it never syncs.

export const BROWSER_LIBRARY_FLAG_KEY = 'majestictab_browser_library';

const storage = () => { try { return globalThis.localStorage || null; } catch { return null; } };

/** True in the MajesticTab app (Tauri), false in a web browser. */
export const isApp = () => Boolean(globalThis.window?.__TAURI__);

export function isBrowserLibraryOn(s = storage()) {
    try { return s?.getItem(BROWSER_LIBRARY_FLAG_KEY) === '1'; } catch { return false; }
}

export function setBrowserLibraryOn(on, s = storage()) {
    try { if (on) s?.setItem(BROWSER_LIBRARY_FLAG_KEY, '1'); else s?.removeItem(BROWSER_LIBRARY_FLAG_KEY); } catch { /* storage unavailable */ }
}

/**
 * True when this device keeps a library: the app, or a browser with the flag on (the settings switch reloads the app on a change).
 * Outside a browser (no window: node, the tests) there is nothing to gate, so it is true. "Not now" on the conversion prompt makes it false for this run.
 */
export const libraryHere = () => (!globalThis.window || isApp() || isBrowserLibraryOn()) && !conversionPutOff();

/** "Not now" on the conversion prompt (conversionPrompt.js): this run of the app opens files only; the next start asks again. */
export const CONVERSION_LATER_KEY = 'majestictab_conversion_later';
export function conversionPutOff() { try { return globalThis.sessionStorage?.getItem(CONVERSION_LATER_KEY) === '1'; } catch { return false; } }
export function putConversionOff() { try { globalThis.sessionStorage?.setItem(CONVERSION_LATER_KEY, '1'); } catch { /* storage unavailable */ } }
