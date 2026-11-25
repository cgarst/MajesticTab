// folderLibraryPins.js
// Pinned artists of the folder library (plan: "Decided 2026-11-24 (library source, flag on, exclusive)"). With the device-local flag ON an artist pin is a `_library/pins`
// record (libraryRecords.pin / unpin / readPins) in the flag-gated IndexedDB library store, which syncs with the library, instead of the device key
// `majestictab_pinned_artists` (that key is neither read nor written with the flag on; its value stays for when the flag is off). Pins are library data, not settings.
// The library views ask "is this artist pinned" synchronously, so the pins are read into a small cache when the library's tree is read (folderLibrarySongs) and a toggle updates
// the cache changes when a toggle's write has succeeded; a write that fails leaves it and shows ARTIST_PIN_NOT_SAVED. With the flag off every call answers null.
import { getFolderLibrary } from './folderLibraryPath.js';
import { showToast } from './utils/toast.js';

export const ARTIST_PIN_NOT_SAVED = 'The pin was not saved';
let cache = new Set();

/** Reads the artist pins from the library (flag on) into the cache. A failed read keeps what was loaded. */
export async function refreshFolderPins(lib = getFolderLibrary()) {
    if (!lib?.enabled) return false;
    try { cache = new Set((await lib.readPins())?.artists || []); return true; } catch (err) { console.warn('Pinned artists could not be read:', err); return false; }
}

/** The pinned artist names as a Set, from the folder library; null with the flag off (the caller reads the old device key). An unloaded cache is an empty set, never the old key. */
export function folderPinnedArtists(lib = getFolderLibrary()) {
    return lib?.enabled ? new Set(cache) : null;
}

/**
 * Toggles an artist pin and answers { pinned, ok } once the write has finished (null with the flag off). The pin shows its real state: the cache changes only after the write
 * succeeded, and a write that fails leaves it as it was, shows ARTIST_PIN_NOT_SAVED and answers { pinned: unchanged, ok: false } (the caller toasts only on ok).
 */
export async function toggleFolderArtistPin(name, lib = getFolderLibrary(), toast = showToast) {
    if (!lib?.enabled || !name) return null;
    const was = cache.has(name);
    try {
        await lib.pinArtist(name, !was);
        if (was) cache.delete(name); else cache.add(name);
        return { pinned: !was, ok: true };
    } catch (err) {
        console.warn('Artist pin was not saved:', err);
        toast(ARTIST_PIN_NOT_SAVED, 'error');
        return { pinned: was, ok: false };
    }
}

/** Tests: the cache back to empty. */
export const resetFolderPins = () => { cache = new Set(); };
