// sessionOverrides.js
// Temporary choices for the song that is open: the notation, Color by track, the string count and how the tab is fitted to the guitar
// in your hands (tuning, capo). Nothing here is saved. The values reset when the song closes, and a different song never
// sees them. The saved starting values live in Settings (notation, Color by track, strings, usual guitar).

let current = { key: null };

/** Starts the id of a file with no library song: what is stored under it goes when the app closes (looseStorage.js). */
export const LOOSE_TAB_MARK = 'unsaved-file-';

/** The id a tab is stored under: library tab, or (marked as not in the library) stored file or file name. */
export function getTabStorageId(file) {
    if (!file) return null;
    if (typeof file === 'string') return file;
    if (file.librarySongId && file.tabId) return `${file.librarySongId}_tab_${file.tabId}`;
    const id = file.tabId || file.fileStoreId || file.name;
    if (!id) return null;
    return file.librarySongId || file.libraryBook ? id : `${LOOSE_TAB_MARK}${id}`;
}

function notify() {
    try { document.dispatchEvent(new CustomEvent('guitar:overrides-changed')); } catch (_) { /* no DOM in tests */ }
}

/** Call when a song opens. A different song starts with no overrides. */
export function beginSong(file) {
    const key = getTabStorageId(file);
    if (key !== current.key) {
        current = { key };
        notify();
    }
}

/** Call when the song closes. */
export function clearOverrides() {
    if (current.key === null && Object.keys(current).length === 1) return;
    current = { key: null };
    notify();
}

/** The override for this file, or undefined when there is none. `null` is a real value: "as written". */
export function getOverride(file, field) {
    if (!file || current.key === null || current.key !== getTabStorageId(file)) return undefined;
    return current[field];
}

export function setOverride(file, field, value) {
    const key = getTabStorageId(file);
    if (!key) return;
    if (current.key !== key) current = { key };
    current[field] = value;
    notify();
}

/** The notation override has no file argument: it belongs to whichever song is open. */
export function getNotationOverride() {
    return current.key === null ? undefined : current.notation;
}

export function setNotationOverride(mode) {
    if (current.key === null) return;
    current.notation = mode;
    notify();
}

/** Color by track, like the notation, belongs to whichever song is open. */
export function getTrackColorsOverride() {
    return current.key === null ? undefined : current.trackColors;
}

/** Pass undefined to go back to the Settings default. */
export function setTrackColorsOverride(enabled) {
    if (current.key === null) return;
    current.trackColors = enabled;
    notify();
}
