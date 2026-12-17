// folderLibraryRename.js
// The device-local part of a rename or move of a path song: the keys on this device that name the old path (stem levels and mutes, recording meta, video history, the
// resume position) are rewritten to the new path. They live in the one device-local entry (folderLibraryPlayer.js). The per-tab settings (View
// choices, strings, tuning, instrument, hidden tracks) are keys of their own in localStorage and move too.
import { deviceLocalKeys, deviceLocalGet, deviceLocalSet } from './folderLibraryPlayer.js';
import { rewriteDeviceKey, rewritePath } from './storage/pathMove.js';
import { TAB_PREFIXES, safeId } from './looseStorage.js';

/**
 * Moves the per-tab settings of the songs `songs` (paths before the move) from `from` to `to`. Their keys hold the path with
 * everything but letters, digits, - and _ replaced, so each song is matched whole, never by a folder above it.
 */
export function followTabSettings(from, to, songs = [from], storage = globalThis.localStorage) {
    if (!storage) return 0;
    const keys = [];
    for (let i = 0; i < storage.length; i++) keys.push(storage.key(i));
    let n = 0;
    for (const song of songs) {
        const target = rewritePath(song, from, to);
        if (target === null) continue;
        const was = safeId(`${song}_tab_`), is = safeId(`${target}_tab_`);
        if (was === is) continue;
        for (const prefix of TAB_PREFIXES) {
            for (const key of keys) {
                if (!key.startsWith(prefix + was)) continue;
                const value = storage.getItem(key);
                if (value === null) continue;
                const next = prefix + is + key.slice(prefix.length + was.length);
                if (storage.getItem(next) === null) storage.setItem(next, value);
                storage.removeItem(key);
                n++;
            }
        }
    }
    return n;
}

/** Moves the device-local entries of every path inside `from` to the same place under `to`. Returns how many were moved. */
export function followDeviceLocal(from, to, songs) {
    let n = followTabSettings(from, to, songs);
    for (const k of deviceLocalKeys()) {
        const next = rewriteDeviceKey(k, from, to);
        if (next === null || next === k) continue;
        const v = deviceLocalGet(k);
        if (next && v && deviceLocalGet(next) === null) deviceLocalSet(next, v);
        deviceLocalSet(k, null);
        n++;
    }
    return n;
}
