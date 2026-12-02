// libraryLocation.js
// Where this device keeps the folder library (decided 2026-11-28):
//   - the desktop app: a visible folder, by default "Music/MajesticTab Library" (a library already in the earlier
//     Music/MajesticTab stays there), which the person can change
//   - the iOS app: "MajesticTab Library" in the app's Documents folder (On My iPhone in Files)
//   - the Android app: the app's own folder
//   - a web browser: IndexedDB (the store it always used)
// A device whose library is already in IndexedDB (an earlier version, or a conversion made before this) keeps using it until the person moves it
// ("Move your library into a folder"): every file is copied and checked, the device switches, and only then is the old copy cleared. The same copy
// runs when the desktop folder is changed. Both keys are device-local: never backed up, never synced.
import { createNativeFolderStore } from './storage/folderStore.js';
import { createIndexedDbStore } from './storage/indexedDbStore.js';
import { copyStore, clearStore } from './storage/storeCopy.js';
import { MOVED_HASHES_KEY } from './storage/songFolderReconcile.js';
import { shareLibraryFolder } from './androidLibraryFiles.js';

export const LIBRARY_FOLDER_KEY = 'majestictab_library_folder';   // the folder chosen on the desktop (empty: the default)
export const LIBRARY_PLACE_KEY = 'majestictab_library_place';     // 'folder' once this device's library lives in its folder

const ls = () => { try { return globalThis.localStorage || null; } catch { return null; } };
const get = (k) => { try { return ls()?.getItem(k) || null; } catch { return null; } };
const set = (k, v) => { try { if (v == null) ls()?.removeItem(k); else ls()?.setItem(k, v); } catch { /* storage unavailable */ } };

/** True in the app (Tauri with its fs plugin), where the library can live in a real folder. */
export const folderPlaceAvailable = () => Boolean(globalThis.window?.__TAURI__?.core?.invoke && globalThis.window?.__TAURI__?.fs);
const invoke = (cmd, args) => globalThis.window.__TAURI__.core.invoke(cmd, args);

/** The library folder's absolute path (made when missing and allowed for the app's file access). `chosen`: a folder the person picked (desktop). */
export async function libraryFolderRoot(chosen = get(LIBRARY_FOLDER_KEY)) {
    return invoke('library_folder_root', { chosen: chosen || null });
}

/** The store over a library folder: the folder itself is the library's root (artist folders directly in it). */
export function folderLibraryStore(root) {
    const listTree = (dir, prefix) => invoke('library_folder_list', { root: dir, prefix: prefix || null });   // the whole listing in one call
    shareLibraryFolder(root);   // Android: the folder shows in the Files app (read-only) unless the setting is off
    const store = createNativeFolderStore(root, { rootName: null, label: 'your library folder', rootLabel: root, listTree });
    return Object.assign(store, { libraryPlace: { kind: 'folder', root }, cacheName: `majestictab_library_cache:${root}` });
}

const idbLibraryStore = (deps) => Object.assign(createIndexedDbStore(deps), { libraryPlace: { kind: 'app-storage', root: null } });

/**
 * The store this device's folder library opens (folderLibrary's createStore). In the app: its folder, unless the library is still in IndexedDB
 * (then IndexedDB, until the person moves it). In a browser: IndexedDB.
 */
/**
 * In a browser: asks the browser to keep this site's storage (so a large library is not cleared when space runs low; Safari may still clear it after
 * weeks without a visit). Answers whether storage is kept: true, false, or null when the browser cannot say. Never throws.
 */
export async function keepBrowserStorage() {
    const s = globalThis.navigator?.storage;
    if (!s?.persist) return null;
    try { return (await s.persisted?.()) || (await s.persist()); } catch { return null; }
}

export async function libraryStoreForThisDevice(deps = {}) {
    if (!folderPlaceAvailable()) { keepBrowserStorage(); return idbLibraryStore(deps); }
    if (get(LIBRARY_PLACE_KEY) !== 'folder') {
        const idb = idbLibraryStore(deps);
        await idb.open({ create: true });
        const any = (await idb.list('')).length > 0;
        if (any) return idb;                      // a library is there: it stays until it is moved
        idb.close?.();
        set(LIBRARY_PLACE_KEY, 'folder');         // nothing to move: the library starts in its folder
    }
    return folderLibraryStore(await libraryFolderRoot());
}

// The reconcile state of a place's own files: rebuilt from the new place's files, never carried
const PLACE_OWN_KV = new Set(['token', 'songs', 'hashes', 'saved', MOVED_HASHES_KEY]);

/** The reconcile state's score hashes (key `path\0size\0version` -> sha256) with each moved file's key on the copy's version; others are dropped. */
function movedHashes(hashes, versions) {
    const out = {};
    for (const [key, sha] of Object.entries(hashes)) {
        const [path, size, version] = key.split('\u0000');
        const v = versions.get(path);
        if (v?.to && v.from === version) out[`${path}\u0000${size}\u0000${v.to}`] = sha;
    }
    return out;
}

/** A cache record with the local versions of moved files renamed: the sync baselines (`treeSync:<location>`, files[path].l) and the per-file
 *  score hashes and pack summaries (`scoreHash:<path>`, `packSummary:<path>`, .l). A version that does not match the moved file's is left alone. */
function withNewVersions(key, value, versions) {
    const renamed = (path, l) => { const v = versions.get(path); return v && v.to && typeof l === 'string' && l === v.from ? v.to : l; };
    if (key.startsWith('treeSync:') && value?.files && typeof value.files === 'object') {
        const files = {};
        for (const [p, f] of Object.entries(value.files)) files[p] = f && typeof f === 'object' ? { ...f, l: renamed(p, f.l) } : f;
        return { ...value, files };
    }
    const m = /^(scoreHash|packSummary):(.+)$/.exec(key);
    if (m && value && typeof value === 'object' && 'l' in value) return { ...value, l: renamed(m[2], value.l) };
    return value;
}

/**
 * Each place keeps a cache database of its own (the store's cacheName; IndexedDB uses the default name). Besides the reconcile state of its files, its
 * `kv` table holds the library's records on this device: the conversion manifest, sync baselines, cloud-only state and the like. A move carries those
 * to the new place's cache (a key the new place already has is kept), so the library opens there as it was; without them the converted library opens
 * with no conversion record and the startup prompt offers to convert again.
 * `versions` (copyStore's Map path -> { from, to }): the records name each file by its version here, and a copy has a new one (its own mtime), so
 * they are renamed to the copy's; otherwise the next sync takes every moved file as changed here and sends it all again.
 */
export async function carryCacheRecords(from, to, deps = {}, versions = null) {
    const { createCacheTable, FOLDER_LIBRARY_CACHE_DB } = await import('./folderLibrary.js');
    const a = createCacheTable({ indexedDB: deps.indexedDB, name: from?.cacheName || FOLDER_LIBRARY_CACHE_DB });
    const b = createCacheTable({ indexedDB: deps.indexedDB, name: to?.cacheName || FOLDER_LIBRARY_CACHE_DB });
    try {
        let carried = 0;
        for (const { key, value } of await a.allKv()) {
            // the score hashes go along under the copies' versions, so the first start in the new place does not read and hash every score again
            if (key === 'hashes' && versions && value && (await b.getKv(MOVED_HASHES_KEY)) == null) { await b.putKv(MOVED_HASHES_KEY, movedHashes(value, versions)); carried++; continue; }
            if (PLACE_OWN_KV.has(key) || (await b.getKv(key)) != null) continue;
            await b.putKv(key, versions ? withNewVersions(key, value, versions) : value);
            carried++;
        }
        return carried;
    } finally { a.close(); b.close(); }
}

/**
 * Moves the library to a folder: from IndexedDB into this device's folder, or (desktop) from the current folder into `toFolder`.
 * `from` is the library's local store (folderLibrary.localStore()), never its cloud-only view: only the files on this device move, and the files kept
 * in the cloud only stay there (their marks move with the sync records).
 * Every file is copied and checked; only after a complete copy does the device switch and the old place get cleared. A stopped or failed copy
 * leaves the old place as it was and in use (the files already copied stay in the new folder, and a second run takes them as copied).
 * @returns { ok, copied, already, total, bytes, root, cleared } | { ok: false, ... }
 */
export async function moveLibrary({ from, toFolder = null, onProgress, shouldStop, deps = {} } = {}) {
    if (!folderPlaceAvailable()) return { ok: false, reason: 'no-folder-here' };
    const root = await libraryFolderRoot(toFolder);
    const target = folderLibraryStore(root);
    await target.open({ create: true });
    if (from?.libraryPlace?.kind === 'folder' && from.libraryPlace.root === root) return { ok: false, reason: 'same-folder', root };
    const source = from || idbLibraryStore(deps);
    if (!from) await source.open({ create: true });
    const out = await copyStore(source, target, { onProgress, shouldStop });
    if (!out.ok) return { ...out, root };
    try { await carryCacheRecords(source, target, deps, out.versions); } catch (err) { return { ok: false, root, problem: { path: null, reason: `the library's records could not be carried over (${err?.message || err})` } }; }
    set(LIBRARY_PLACE_KEY, 'folder');
    if (toFolder) set(LIBRARY_FOLDER_KEY, toFolder);
    let cleared = 0;
    try { cleared = await clearStore(source); } catch (err) { return { ...out, ok: true, root, cleared, clearFailed: err?.message || String(err) }; }
    try { await source.removeRootIfEmpty?.(); } catch { /* an old folder left behind is harmless: it is no longer used */ }
    return { ...out, root, cleared };
}

/**
 * What a folder holds, before the desktop opens it as the library (Change folder): { root, empty, library }. `library` is true when it has the
 * library's own `_library` folder. Allows the folder for the app's file access (and makes it when missing). Reads only.
 */
export async function inspectLibraryFolder(folder) {
    const root = await libraryFolderRoot(folder);
    const entries = await globalThis.window.__TAURI__.fs.readDir(root);
    const names = entries.map((e) => e.name).filter((n) => n && !n.startsWith('.'));
    return { root, empty: names.length === 0, library: names.includes('_library') };
}

/**
 * Opens another folder as this device's library from the next start (desktop): nothing is copied, moved or removed; the library in the earlier
 * folder stays there as it was. Each folder keeps its own records on this device (its cache), so switching back finds them again.
 */
export function useLibraryFolder(folder) {
    set(LIBRARY_PLACE_KEY, 'folder');
    set(LIBRARY_FOLDER_KEY, folder);
}
