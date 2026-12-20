// libraryHere.js
// Does this device keep a library? The app always does. A web browser never keeps a library (decided 2026-12-09):
// it opens files directly and keeps nothing. The library screens, Setlists, Save to library, pins, adding
// recordings or sync points, backup and restore are off. A pack opened from a file still plays what it carries
// (its recordings, videos and sync points).

// The one browser with a library is web access (webRemote.js): a window onto the desktop app's library, not one of its own.

/** True in a browser that the desktop app serves (web access). */
export const isWebRemote = () => Boolean(globalThis.window?.__MT_REMOTE__);

/** True in the MajesticTab app (Tauri), false in a web browser. */
export const isApp = () => Boolean(globalThis.window?.__TAURI__);

/**
 * True when there is a library to show: the app, web access to it, or outside a browser (node, the tests).
 */
export const libraryHere = () => !globalThis.window || isApp() || isWebRemote();
