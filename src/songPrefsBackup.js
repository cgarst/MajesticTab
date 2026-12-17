// songPrefsBackup.js
// The per-song choices a backup carries (backupRestore.js). No DOM, so it runs under node.

import { TAB_PREFIXES, isLooseStorageKey } from './looseStorage.js';
import { deviceLocalKeys, deviceLocalGet, deviceLocalSet } from './folderLibraryPlayer.js';

// What is remembered for a song besides its media: View choices (with the synth mix and text version), tuning, instrument,
// drawn tracks and the stem mix. Strings travel as gpTabStrings. A file opened outside the library is left out.
const STEM_MIX_PREFIXES = ['stem_mutes_', 'stem_levels_'];
const isSongPrefKey = (k) => [...TAB_PREFIXES, ...STEM_MIX_PREFIXES].some((p) => k.startsWith(p)) && !isLooseStorageKey(k);
const isPathStemKey = (k) => k.includes('folderlib~') && STEM_MIX_PREFIXES.some((p) => k.startsWith(p));

export function collectSongPrefs() {
    const out = {};
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && isSongPrefKey(k) && !k.startsWith('gp_tab_strings_')) out[k] = localStorage.getItem(k);
    }
    // A library song's stem mix is inside the one device entry (folderLibraryPlayer.js)
    for (const k of deviceLocalKeys()) if (isPathStemKey(k)) out[k] = deviceLocalGet(k);
    return out;
}

export function restoreSongPrefs(prefs, { wipe }) {
    for (const [k, v] of Object.entries(prefs)) {
        if (!isSongPrefKey(k)) continue;
        if (isPathStemKey(k)) {
            if (wipe || deviceLocalGet(k) === null) deviceLocalSet(k, String(v));
        } else if (wipe || localStorage.getItem(k) === null) {
            localStorage.setItem(k, String(v));
        }
    }
}
