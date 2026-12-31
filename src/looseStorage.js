// looseStorage.js
// What the reader keeps for a file opened outside the library lasts only until the app closes, or until Save to library
// moves it to the song. It is written to the usual stores while the app runs (the player reads them by key), and what an
// earlier run left is removed at startup. Two marks find it: the song key of a directly opened file (OPEN_KEY_MARK,
// songKey.js: audio files, videos, sync points and the choices between them) and the tab id of a file with no library song
// (LOOSE_TAB_MARK, sessionOverrides.js: the per-tab settings). No DOM; the stores are read through dynamic imports.

import { LOOSE_TAB_MARK } from './utils/sessionOverrides.js';

// `open~<encoded name>~<size> <title>`, as it is in a song key or (encoded once or twice) inside a storage key
const LOOSE_SONG = /open~[^ ]*?~\d+(?: |%20|%2520)/i;
export const isLooseStorageKey = (key) => typeof key === 'string' && (LOOSE_SONG.test(key) || key.includes(LOOSE_TAB_MARK));

function removeFrom(storage) {
    const stale = [];
    for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (isLooseStorageKey(k)) stale.push(k);
    }
    for (const k of stale) storage.removeItem(k);
}

/**
 * Removes what earlier runs kept for files opened outside the library. Call it after initSyncRecordStore and before a file
 * opens: the localStorage entries are gone when it returns, the promise settles when the sync points and audio are too.
 * An audio file a song also uses is kept, only unlinked.
 */
export function clearLooseStorage() {
    try { removeFrom(localStorage); } catch { /* storage unavailable */ }
    const rest = async () => {
        const { recordStorage } = await import('./audioSync/syncRecordStore.js');
        removeFrom(recordStorage);
        const { listAudioFiles, unlinkAudioFile } = await import('./audioSync/audioFileStore.js');
        for (const meta of await listAudioFiles()) {
            for (const key of meta.songKeys || []) if (isLooseStorageKey(key)) await unlinkAudioFile(meta.id, key);
        }
    };
    return rest().catch(() => { /* a store is not available */ });
}

export const TAB_PREFIXES = ['gp_hidden_tracks_guitar_', 'gp_hidden_tracks_bass_', 'gp_tab_strings_guitar_', 'gp_tab_strings_bass_', 'gp_tab_instrument_mode_', 'gp_tab_adapt_', 'majestic_view_prefs_', 'majestictab_rig_map_', 'majestictab_rig_song_'];
export const safeId = (id) => String(id).toLowerCase().replace(/[^a-z0-9_-]/g, '_');

/** Save to library: the per-tab settings of the loose file (`fromId`) become the saved tab's (`toId`). */
export function moveTabSettings(fromId, toId, storage = globalThis.localStorage) {
    if (!fromId || !toId || fromId === toId) return;
    for (const prefix of TAB_PREFIXES) {
        try {
            const value = storage.getItem(prefix + safeId(fromId));
            if (value === null) continue;
            storage.setItem(prefix + safeId(toId), value);
            storage.removeItem(prefix + safeId(fromId));
        } catch { /* storage unavailable */ }
    }
}
