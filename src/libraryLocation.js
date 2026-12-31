// libraryLocation.js
// Where this device keeps the folder library (decided 2026-11-28):
//   - the desktop app: a visible folder, by default "Music/MajesticTab Library" (a library already in the earlier
//     Music/MajesticTab stays there), which the person can change
//   - the iOS app: "MajesticTab Library" in the app's Documents folder (On My iPhone in Files), or any folder chosen in the Files app
//   - the Android app: the app's own folder, or any folder chosen with the system folder picker (a content URI, no path)
// The desktop can move the library to another folder: every file is copied and checked, the device switches, and only then is the old copy cleared.
// The chosen folder is device-local: never backed up, never synced.
import { libraryServer, libraryServerStore } from './libraryServer.js';
import { LIBRARY_FOLDER_KEY, LIBRARY_SERVER_KEY, rememberActivePlace, movedPlace } from './libraryPlaces.js';
import { createNativeFolderStore } from './storage/folderStore.js';
import { copyStore, clearStore } from './storage/storeCopy.js';
import { MOVED_HASHES_KEY } from './storage/songFolderReconcile.js';
import { shareLibraryFolder } from './androidLibraryFiles.js';
import { phoneFolderState, safStoreFor, iosCoordination, bindRescanOnResume, rescanLibrary } from './phoneLibraryFolder.js';
import { isWebRemote } from './libraryHere.js';

export { LIBRARY_FOLDER_KEY };

const ls = () => { try { return globalThis.localStorage || null; } catch { return null; } };
const get = (k) => { try { return ls()?.getItem(k) || null; } catch { return null; } };
const set = (k, v) => { try { if (v == null) ls()?.removeItem(k); else ls()?.setItem(k, v); } catch { /* storage unavailable */ } };

/** True where the library can live in a real folder: the app (Tauri with its fs plugin), or web access to it (webRemote.js). */
export const folderPlaceAvailable = () => isWebRemote() || Boolean(globalThis.window?.__TAURI__?.core?.invoke && globalThis.window?.__TAURI__?.fs);
const invoke = (cmd, args) => (isWebRemote() ? globalThis.window.__MT_REMOTE__.invoke(cmd, args) : globalThis.window.__TAURI__.core.invoke(cmd, args));

/** The library folder's absolute path (made when missing and allowed for the app's file access). `chosen`: a folder the person picked (desktop). */
export async function libraryFolderRoot(chosen = get(LIBRARY_FOLDER_KEY)) {
    return invoke('library_folder_root', { chosen: chosen || null });
}

/**
 * The store over a library folder: the folder itself is the library's root (artist folders directly in it).
 * `picked` (iOS): the folder was chosen in the Files app. A cloud provider or sync tool watches it, so changes to a file already there go through
 * the file coordinator, a file that is not on the device is fetched before it is read, and iCloud placeholders are listed as the files they stand for.
 * `container` (iOS): the app's own iCloud Drive folder. It has no grant to coordinate, so files are written plainly; evicted files are listed and
 * fetched with icloud_download.
 */
export function folderLibraryStore(root, { picked = null, container = false } = {}) {
    const listTree = (dir, prefix, stubs) => invoke('library_folder_list', { root: dir, prefix: prefix || null, stubs: Boolean(stubs) });   // the whole listing in one call
    if (!picked) shareLibraryFolder(root);   // Android: the folder shows in the Files app (read-only) unless the setting is off
    const coordinate = picked && !container ? iosCoordination() : undefined;
    const icloud = container ? { download: (path) => invoke('icloud_download', { path }), listsEvicted: true }
        : coordinate ? { download: coordinate.fetch, listsEvicted: true } : undefined;
    const store = createNativeFolderStore(root, {
        rootName: null, label: 'your library folder', rootLabel: picked?.name || (isWebRemote() ? 'your computer' : root), listTree, coordinate, icloud,
        ...(isWebRemote() ? { fs: globalThis.window.__MT_REMOTE__.fs } : {}),
    });
    return Object.assign(store, { libraryPlace: { kind: 'folder', root, ...(picked ? { name: picked.name, chosen: true } : {}) }, cacheName: `majestictab_library_cache:${root}` });
}

/** The store over a folder chosen with Android's folder picker. Its place has no path: `root` is the folder's name, for display. */
async function safLibraryStore(choice) {
    const store = await safStoreFor(choice);
    return Object.assign(store, { libraryPlace: { kind: 'saf-folder', root: choice.name || 'the chosen folder', name: choice.name, chosen: true, uri: choice.uri }, cacheName: `majestictab_library_cache:saf:${choice.uri.uri || choice.uri}` });
}

/** The folder opened on a phone: what the person chose (or the default, and why), found once at start. */
export async function phoneFolderChoice() {
    return folderPlaceAvailable() ? phoneFolderState() : { kind: 'none' };
}

// A chosen folder that cannot be reached any more: the default opens meanwhile, and the person is told once per run
let toldLost = false;
async function tellLost(choice) {
    if (toldLost) return;
    toldLost = true;
    try { (await import('./utils/toast.js')).showToast(`The library folder${choice.name ? ` ${choice.name}` : ''} is not available. MajesticTab is using the default folder until you choose it again in Settings.`, 'warning'); } catch { /* no toast here */ }
}

/** The store this device's folder library opens (folderLibrary's createStore): the library folder in the app. */
export async function libraryStoreForThisDevice() {
    if (!folderPlaceAvailable()) throw new Error('Folder library is only available in the MajesticTab app');
    if (isWebRemote()) {
        watchForChanges();
        return folderLibraryStore(await libraryFolderRoot());
    }
    const server = libraryServer();
    if (server) return libraryServerStore(server);
    const choice = await phoneFolderChoice();
    if (choice.kind === 'lost') tellLost(choice);
    if (choice.kind === 'saf') {
        const store = await safLibraryStore(choice);
        bindRescanOnResume(rescanLibrary, choice);
        return store;
    }
    if (choice.kind === 'path' || choice.kind === 'icloud') {
        const store = folderLibraryStore(await libraryFolderRoot(choice.path), { picked: choice, container: choice.kind === 'icloud' });
        bindRescanOnResume(rescanLibrary, choice);
        return store;
    }
    const store = folderLibraryStore(await libraryFolderRoot());
    bindRescanOnResume(rescanLibrary, choice);
    return store;
}

// Web access: what the computer or another browser changed shows when this page comes back to the front
let watching = false;
function watchForChanges() {
    if (watching) return;
    watching = true;
    globalThis.document?.addEventListener('visibilitychange', () => { if (!document.hidden) rescanLibrary().catch(() => {}); });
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

/** A cache record with the local versions of moved files renamed (`scoreHash:<path>`, `packSummary:<path>`, .l). A version that does not match the moved file's is left alone. */
function withNewVersions(key, value, versions) {
    const renamed = (path, l) => { const v = versions.get(path); return v && v.to && typeof l === 'string' && l === v.from ? v.to : l; };
    const m = /^(scoreHash|packSummary):(.+)$/.exec(key);
    if (m && value && typeof value === 'object' && 'l' in value) return { ...value, l: renamed(m[2], value.l) };
    return value;
}

/**
 * Each place keeps a cache database of its own (the store's cacheName; IndexedDB uses the default name). Besides the reconcile state of its files, its
 * `kv` table holds the library's records on this device: the conversion record and the like. A move carries those
 * to the new place's cache (a key the new place already has is kept), so the library opens there as it was.
 * `versions` (copyStore's Map path -> { from, to }): the records name each file by its version here, and a copy has a new one (its own mtime), so
 * they are renamed to the copy's.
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
 * Moves the library from the current folder (`from`) into `toFolder` (desktop).
 * Every file is copied and checked; only after a complete copy does the device switch and the old place get cleared. A stopped or failed copy
 * leaves the old place as it was and in use (the files already copied stay in the new folder, and a second run takes them as copied).
 * @returns { ok, copied, already, total, bytes, root, cleared } | { ok: false, ... }
 */
export async function moveLibrary({ from, toFolder, onProgress, shouldStop, deps = {} } = {}) {
    if (!folderPlaceAvailable()) return { ok: false, reason: 'no-folder-here' };
    const root = await libraryFolderRoot(toFolder);
    const target = folderLibraryStore(root);
    await target.open({ create: true });
    if (from.libraryPlace?.root === root) return { ok: false, reason: 'same-folder', root };
    const source = from;
    const out = await copyStore(source, target, { onProgress, shouldStop });
    if (!out.ok) return { ...out, root };
    try { await carryCacheRecords(source, target, deps, out.versions); } catch (err) { return { ok: false, root, problem: { path: null, reason: `the library's records could not be carried over (${err?.message || err})` } }; }
    movedPlace(get(LIBRARY_FOLDER_KEY));
    set(LIBRARY_FOLDER_KEY, toFolder);
    rememberActivePlace();
    let cleared = 0;
    try { cleared = await clearStore(source); } catch (err) { return { ...out, ok: true, root, cleared, clearFailed: err?.message || String(err) }; }
    try { await source.removeRootIfEmpty?.(); } catch { /* an old folder left behind is harmless: it is no longer used */ }
    return { ...out, root, cleared };
}

/**
 * What a folder holds, before the desktop opens it as the library (Open another folder): { root, empty, library }. `library` is true when it has the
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
    rememberActivePlace();
    set(LIBRARY_SERVER_KEY, null);   // a server would be opened in its stead
    set(LIBRARY_FOLDER_KEY, folder);
    rememberActivePlace();
}
