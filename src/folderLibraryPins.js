// folderLibraryPins.js
// Pinned artists of the folder library (plan: "Decided 2026-11-24 (library source, flag on, exclusive)"). An artist pin is a `_library/pins`
// record (libraryRecords.pin / unpin / readPins) in the library's own store, which syncs with the library, instead of the device key
// `majestictab_pinned_artists` (that key is neither read nor written; its value stays for a device that keeps no library). Pins are library data, not settings.
// The library views ask "is this artist pinned" synchronously, so the pins are read into a small cache when the library's tree is read (folderLibrarySongs) and a toggle updates
// the cache changes when a toggle's write has succeeded; a write that fails leaves it and shows ARTIST_PIN_NOT_SAVED. Where this device keeps no library every call answers null.
import { getFolderLibrary } from './folderLibraryPath.js';
import { showToast } from './utils/toast.js';

export const ARTIST_PIN_NOT_SAVED = 'The pin was not saved';
let cache = new Set();
let classtabCache = { composers: [], pieces: [] };   // Classical tab pins: composer names and { composer, title }

/** Reads the artist pins from the library into the cache. A failed read keeps what was loaded. */
export async function refreshFolderPins(lib = getFolderLibrary()) {
    if (!lib?.enabled) return false;
    try { const pins = await lib.readPins(); cache = new Set(pins?.artists || []); classtabCache = { composers: [...(pins?.composers || [])], pieces: [...(pins?.pieces || [])] }; return true; } catch (err) { console.warn('Pinned artists could not be read:', err); return false; }
}

/** What is pinned as far as it has been read, to tell whether a read changed it. */
export const folderPinsSignature = () => JSON.stringify([[...cache].sort(), classtabCache]);

/** The pinned artist names as a Set, from the folder library; null where this device keeps no library (the caller reads the old device key). An unloaded cache is an empty set, never the old key. */
export function folderPinnedArtists(lib = getFolderLibrary()) {
    return lib?.enabled ? new Set(cache) : null;
}

/**
 * Toggles an artist pin and answers { pinned, ok } once the write has finished (null where this device keeps no library). The pin shows its real state: the cache changes only after the write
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

const fold = (v) => String(v ?? '').normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

/** The Classical tab pins from the folder library ({ composers: [name], pieces: [{ composer, title }] }); null where this device keeps no library (the caller reads the old device key). */
export function folderClasstabPins(lib = getFolderLibrary()) {
    return lib?.enabled ? { composers: [...classtabCache.composers], pieces: classtabCache.pieces.map((p) => ({ ...p })) } : null;
}

/**
 * Toggles a Classical tab composer pin (`piece` null) or piece pin as a `_library/pins` record (kind composer or piece) and answers { pinned, ok } after the write (null with the flag
 * off). Like artist pins: the cache changes only when the write succeeded, a failure toasts ARTIST_PIN_NOT_SAVED and answers ok false.
 */
export async function toggleFolderClasstabPin(composer, title = null, lib = getFolderLibrary(), toast = showToast) {
    if (!lib?.enabled || !composer) return null;
    const piece = title !== null && title !== undefined;
    const was = piece
        ? classtabCache.pieces.some((p) => fold(p.composer) === fold(composer) && fold(p.title) === fold(title))
        : classtabCache.composers.some((c) => fold(c) === fold(composer));
    try {
        await lib.pinKind(piece ? { kind: 'piece', composer, name: title } : { kind: 'composer', name: composer }, !was);
        if (piece) classtabCache.pieces = was ? classtabCache.pieces.filter((p) => !(fold(p.composer) === fold(composer) && fold(p.title) === fold(title))) : [...classtabCache.pieces, { composer, title }];
        else classtabCache.composers = was ? classtabCache.composers.filter((c) => fold(c) !== fold(composer)) : [...classtabCache.composers, composer];
        return { pinned: !was, ok: true };
    } catch (err) {
        console.warn('Classical tab pin was not saved:', err);
        toast(ARTIST_PIN_NOT_SAVED, 'error');
        return { pinned: was, ok: false };
    }
}

/** Tests: the caches back to empty. */
export const resetFolderPins = () => { cache = new Set(); classtabCache = { composers: [], pieces: [] }; };
