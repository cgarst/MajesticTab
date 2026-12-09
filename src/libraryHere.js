// libraryHere.js
// Does this device keep a library? The app always does. A web browser never keeps a library (decided 2026-12-09):
// it opens files directly and keeps nothing. The library screens, Setlists, Save to library, pins, adding
// recordings or sync points, backup and restore are off. A pack opened from a file still plays what it carries
// (its recordings, videos and sync points).

/** True in the MajesticTab app (Tauri), false in a web browser. */
export const isApp = () => Boolean(globalThis.window?.__TAURI__);

/**
 * True when this device keeps a library: the app, or outside a browser (node, the tests).
 */
export const libraryHere = () => !globalThis.window || isApp();
