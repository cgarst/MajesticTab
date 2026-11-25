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
let classtabCache = { composers: [], pieces: [] };   // Classical tab pins: composer names and { composer, title }

/** Reads the artist pins from the library (flag on) into the cache. A failed read keeps what was loaded. */
export async function refreshFolderPins(lib = getFolderLibrary()) {
    if (!lib?.enabled) return false;
    try { const pins = await lib.readPins(); cache = new Set(pins?.artists || []); classtabCache = { composers: [...(pins?.composers || [])], pieces: [...(pins?.pieces || [])] }; return true; } catch (err) { console.warn('Pinned artists could not be read:', err); return false; }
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

const fold = (v) => String(v ?? '').normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

/** The Classical tab pins from the folder library ({ composers: [name], pieces: [{ composer, title }] }); null with the flag off (the caller reads the old device key). */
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

export const CLASSTAB_PINS_COPIED_KEY = 'majestictab_folderlib_classtab_copied';   // device-local done marker; in no backup or sync list
const safeStorage = () => { try { return globalThis.localStorage || null; } catch { return null; } };

/**
 * The first time the flag is on: copies the old Classical pins (device key `majestictab_classtab_pins`) once into `_library/pins`, create-only. The marker is set only when nothing failed
 * and no file was unreadable, so a failed run is tried again at the next read. A failure never breaks the library (it only warns). The old key is left as it is. Returns true when the copy ran
 * and finished, false otherwise (flag off, already done, nothing to copy, or failed).
 */
export async function copyOldClasstabPinsOnce(lib = getFolderLibrary(), storage = safeStorage()) {
    if (!lib?.enabled || !storage) return false;
    try {
        if (storage.getItem(CLASSTAB_PINS_COPIED_KEY)) return false;
        const raw = storage.getItem('majestictab_classtab_pins');
        if (raw) {
            const report = await lib.copyClasstabPins(raw);
            if (!report || report.failed.length || report.unreadable.length) return false;
            await refreshFolderPins(lib);
        }
        storage.setItem(CLASSTAB_PINS_COPIED_KEY, String(Date.now()));
        return !!raw;
    } catch (err) { console.warn('The old Classical pins could not be copied:', err); return false; }
}
