// folderLibraryRecents.js
// Recents of the folder library (plan: song-folder-library-plan.md, "Decided 2026-11-24 (library source, flag on, exclusive)"). With the device-local flag
// `majestictab_folder_library` ON, opening a song by path records an entry in this device's `_library/recents` file (libraryRecords.recordOpen: newest first, one
// entry per path, the last 15), and the Recents view reads every device's file merged (readAllRecents; an idle device file is only listed, never deleted).
// This REVERSES the earlier "a path open adds no recents entry" step. Nothing here touches the old recents store: where this device keeps no library every call answers null at once.
// Writes go to the flag-gated IndexedDB library store only, never library.json and never at startup (an open is the trigger).
import { getFolderLibrary, pathLibrary, pathScoreTabs } from './folderLibraryPath.js';
import { readFolderResume } from './folderLibraryResume.js';
import { folderLibrarySongs, folderLibrarySong } from './folderLibrarySongs.js';

const RECENT_DEDUPE_MS = 3000;   // one open reaches two recording call sites (loadFile and the score handler)
const lastRecorded = new Map();

/**
 * Records the open of a path song: { path, sha256 } or a loaded File (librarySongId, tabId). Null where this device keeps no library or for a non-path id; otherwise the saved record.
 * A write that fails is logged and answers null (an open must never fail because of recents).
 */
export async function recordPathOpen(target, lib = getFolderLibrary(), now = Date.now()) {
    const path = target?.path ?? target?.librarySongId;
    if (!pathLibrary(path, lib)) return null;
    const last = lastRecorded.get(path);
    if (last !== undefined && now - last < RECENT_DEDUPE_MS) return null;
    lastRecorded.set(path, now);
    try { return await lib.recordOpen(path, target.sha256 ?? target.tabId ?? null); } catch (err) { console.warn('Recents could not be saved:', err); return null; }
}

/** Tests: forget what was just recorded. */
export const resetRecentDedupe = () => lastRecorded.clear();

/**
 * Recents as the old records the Recents view and its resume card expect, merged across devices. Null where this device keeps no library (the caller reads the old records).
 * An entry whose song is not in the tree now is left out of the list and kept in the file.
 */
export async function folderRecents(limit = 15, lib = getFolderLibrary(), { wait = true } = {}) {
    if (!lib?.enabled) return null;
    try { await folderLibrarySongs(lib, undefined, { wait }); } catch { /* the list below then holds what was loaded */ }
    let entries;
    try { entries = await lib.readRecents(50); } catch (err) { console.warn('Recents could not be read:', err); return []; }
    const out = [];
    for (const e of entries || []) {
        const song = folderLibrarySong(e.path, lib);
        if (!song) continue;
        const tabs = pathScoreTabs(e.path, lib) || [];
        const tab = tabs.find((t) => t.id === e.sha256) || null;
        const opt = song.tabOptions.find((t) => t.id === tab?.id) || null;
        out.push({
            id: `${e.path}_recent`, name: tab?.name || song.title, fileName: tab?.name || song.title, tabId: tab?.id ?? null, tabName: tab?.name || null,
            startPage: tab?.startPage ?? null, endPage: tab?.endPage ?? null, providerId: 'folder', relativePath: e.path, librarySongId: e.path,
            songTitle: song.title, artist: song.artist, album: song.album, coverUrl: song.coverUrl || null, tuning: opt?.tuning || null, stringCount: null,
            tunings: song.tunings, hiddenTunings: song.hiddenTunings, openedAt: e.openedAt, device: e.device,
            ...(readFolderResume(e.path) || {}),   // this device's own position (not in the recents file)
        });
        if (out.length >= limit) break;
    }
    return out;
}

// ---- editing: Remove from Recents, Clear history, Undo. They edit THIS device's own file only; another device's file is never touched. ----

const pathOfRecentId = (id) => (typeof id === 'string' && id.endsWith('_recent') ? id.slice(0, -'_recent'.length) : null);

/**
 * Remove one item (the row id is `<path>_recent`). Null where this device keeps no library. Otherwise { entry, stillShown }: `entry` is what this device's file held (null when the
 * item comes from another device's file only), `stillShown` is true when another device's file still lists the path, so the merged view keeps showing it.
 */
export async function removeFolderRecent(id, lib = getFolderLibrary()) {
    if (!lib?.enabled) return null;
    const path = pathOfRecentId(id);
    if (!path) return null;
    const out = await lib.removeRecent(path);
    const rest = (await lib.readRecents(50)) || [];
    return { entry: out ? out.entry : null, stillShown: rest.some((e) => e.path === path) };
}

/** Clear history: empties this device's file. Null where this device keeps no library. Otherwise { entries, stillShown } (stillShown: other devices' files still list something). */
export async function clearFolderRecents(lib = getFolderLibrary()) {
    if (!lib?.enabled) return null;
    const out = await lib.clearRecents();
    const rest = (await lib.readRecents(50)) || [];
    return { entries: out ? out.entries : [], stillShown: rest.length > 0 };
}

/** Undo of a remove or clear: puts the entries back into this device's file. Null where this device keeps no library. */
export async function restoreFolderRecents(entries, lib = getFolderLibrary()) {
    if (!lib?.enabled) return null;
    return lib.restoreRecents(entries);
}
