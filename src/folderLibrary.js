// folderLibrary.js
// The one entry point to the folder-tree library (plan: song-folder-library-plan.md): the library wherever this device keeps one
// (libraryHere.js: the app always, a browser only with its library flag). Where there is none (a browser without the flag) every call returns an empty result at once and touches nothing, and importing this file has no side effect.
//
// It: opens the library's own IndexedDB store (storage/indexedDbStore.js, database `majestictab_library_files`, never
// `majestictab_db`), runs reconcile over it, builds a merged view per song and book with the pack reader, and keeps the reconcile
// cache in a second own database (`majestictab_library_cache`): one row per file (path, size, version, modifiedTime) plus the feed
// token, the per-song fingerprints and the hashes of loose scores. The cache is only a cache: it is never synced, and losing it costs
// one full listing. The tree is read only except `writeMapping` and `setSelected` (wiring step 3: a path song's mappings and chosen recordings, to this library's own store only).
import { libraryCounts, libraryUsage } from './folderLibraryUsage.js';
import { libraryHere } from './libraryHere.js';
import { createIndexedDbStore, INDEXED_DB_STORE_NAME } from './storage/indexedDbStore.js';
import { addToSongFolder, songFolderFor } from './storage/songFolderAdd.js';
import { addBookToFolder, addSlicesToBook, setSongBookPages } from './storage/bookFolderAdd.js';
import { reconcile, MOVED_HASHES_KEY } from './storage/songFolderReconcile.js';
import { loadSongView, bookPrintOf, isTextTabRel, isTextTabId } from './storage/songFolderMerge.js';
import { ConflictError } from './storage/contract.js';
import { createPackSummaryReader } from './storage/songFolderPackReader.js';
import { storeSource } from './storage/packStore.js';
import { sha256 } from './mpak/core/index.js';
import { writeMappingFile, writeSelected, writeAudio, writeStemGroup, writePinned, writeDefaultTab, writeSongFacts, writeSongMusicBrainz, writeTabTuning, writeSynthMidi } from './folderLibraryWrite.js';
import { readSongJson } from './storage/songJson.js';
import * as housekeeping from './folderLibraryHousekeeping.js';
import { planFolderMove, planFolderDelete, runFolderMove, runFolderDelete, isInside } from './storage/pathMove.js';
import { planBulkRemove, runBulkRemove } from './storage/bulkRemove.js';
import { replaceScoreFile } from './storage/songFolderReplace.js';
import { followMove } from './folderLibraryMove.js';
import { foldName } from './storage/layoutNames.js';
import { planSongCombine, runSongCombine } from './storage/songCombine.js';
import { recordDeletion, readTombstones, tombstoneIndex, removedElsewhere } from './storage/libraryTombstones.js';
import { collectTree, restoreTree as restoreTreeFiles } from './storage/treeBackup.js';
import { runTreeSync, countTreeEntries, emptyBaseline, treeBaselineKey, CLOUD_ONLY, isCloudOnlyVersion, cloudOnlyVersion, TREE_CURRENT_KEY } from './storage/treeSync.js';
import { keepRule, planEviction, applyEviction, fetchCloudOnly, CloudOnlyError, isPackPath, isHashedPath, canBeCloudOnly } from './storage/onlineOnly.js';
import { createCloudOnlyView } from './storage/cloudOnlyView.js';
import { markAfterTreeSync } from './storage/conversionMarker.js';
import { exportSongAsMpak, exportTreeAsMpaks, exportTreeFiles } from './storage/folderExport.js';
import { recordReport } from './syncReport.js';
import { readIgnored, recordOpen, readAllRecents, removeRecent, clearRecents, restoreRecents, listRecords, saveSetlist, setlistFileStem, deleteRecord, pin as pinRecord, unpin as unpinRecord, readPins } from './storage/libraryRecords.js';
import { startBackgroundTask } from './utils/androidBackgroundTask.js';
import { startIosBackgroundTask } from './utils/iosBackgroundTask.js';
import { nativePlaceOf, nativeRead as defaultNativeRead, NATIVE_INPUTS_FORMAT } from './libraryReadNative.js';

/** The identity of a setlist's tombstone: its id with a scheme, so it can never be the path of a song folder (folder names have no colon). */
export const setlistTombstonePath = (id) => `setlist:${id}`;
export const FOLDER_LIBRARY_CACHE_DB = 'majestictab_library_cache';
export const FOLDER_LIBRARY_DEVICE_KEY = 'majestictab_library_device_id';   // device-local name of this device's `_library/recents` file; in no backup or sync list
const FILES = 'files';
const KV = 'kv';
const INPUTS = 'inputs';   // per song folder: what the native read gathered of it, with the fingerprint it was read at (see `readTreeNatively`)

const safeStorage = () => { try { return globalThis.localStorage || null; } catch { return null; } };

/** The folder library is the library wherever this device keeps one (libraryHere.js): the app always, a browser with its library flag. */
export function isFolderLibraryEnabled() { return libraryHere(); }

/** This device's stable name for its recents file: made once, kept in localStorage (device-local, never synced), in memory when the storage cannot be written. */
export function deviceName(storage = safeStorage()) {
    try {
        const have = storage?.getItem(FOLDER_LIBRARY_DEVICE_KEY);
        if (have) return have;
        const made = `d-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
        storage?.setItem(FOLDER_LIBRARY_DEVICE_KEY, made);
        return made;
    } catch { return memoryDevice; }
}
const memoryDevice = `d-${Math.random().toString(36).slice(2, 10)}`;

/** What kind of device this is, in words for another device's screen ("converted on a Mac"): never the internal id deviceName() gives. */
export function deviceLabel(nav = globalThis.navigator) {
    const ua = String(nav?.userAgent || '');
    const app = Boolean(globalThis.window?.__TAURI__);
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && (nav?.maxTouchPoints || 0) > 1)) return 'an iPad';
    if (/iPhone|iPod/.test(ua)) return 'an iPhone';
    if (/Android/.test(ua)) return 'an Android device';
    const os = /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux|X11/.test(ua) ? 'Linux' : null;
    if (!os) return 'another device';
    if (!app) return `a web browser on ${os}`;
    return { Mac: 'a Mac', Windows: 'a Windows PC', Linux: 'a Linux computer' }[os];
}

const request = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

/** The reconcile cache on its own database: per-file rows in `files`, and `kv` for the token, songs and hashes. */
export function createCacheTable({ indexedDB: factory, IDBKeyRange: _range, name = FOLDER_LIBRARY_CACHE_DB } = {}) {
    let db = null;
    const idb = () => factory || globalThis.indexedDB;
    async function open() {
        if (db) return db;
        if (!idb()) throw new Error('IndexedDB is not available here');
        db = await new Promise((resolve, reject) => {
            const req = idb().open(name, 2);
            req.onupgradeneeded = () => {
                const have = req.result.objectStoreNames;
                if (!have.contains(FILES)) req.result.createObjectStore(FILES, { keyPath: 'path' });
                if (!have.contains(KV)) req.result.createObjectStore(KV, { keyPath: 'key' });
                if (!have.contains(INPUTS)) req.result.createObjectStore(INPUTS, { keyPath: 'path' });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return db;
    }
    return {
        /** The saved reconcile state, or null when there is none. */
        async load() {
            const d = await open();
            const tx = d.transaction([FILES, KV], 'readonly');
            const [rows, kv] = await Promise.all([request(tx.objectStore(FILES).getAll()), request(tx.objectStore(KV).getAll())]);
            const meta = Object.fromEntries(kv.map((r) => [r.key, r.value]));
            if (!meta.saved) return null;
            return {
                table: Object.fromEntries(rows.map(({ path, ...e }) => [path, e])),
                token: meta.token ?? null, songs: meta.songs || {}, hashes: meta.hashes || {},
            };
        },
        /** Every row of the `inputs` table (the native read's gathered inputs per song folder). */
        async loadInputs() {
            const d = await open();
            return request(d.transaction([INPUTS], 'readonly').objectStore(INPUTS).getAll());
        },
        /**
         * Replaces the saved state in one transaction: changed rows are put, rows no longer listed are deleted.
         * `inputs` ({ put: [row], drop: [path] }) is written in that same transaction, so the state and the inputs it describes are never from different reads.
         */
        async save(state, inputs = null) {
            const d = await open();
            const tx = d.transaction(inputs ? [FILES, KV, INPUTS] : [FILES, KV], 'readwrite');
            const files = tx.objectStore(FILES), kv = tx.objectStore(KV);
            const done = new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
            done.catch(() => {});
            const old = new Map((await request(files.getAll())).map((r) => [r.path, r]));
            const puts = [];
            for (const [path, e] of Object.entries(state.table)) {
                const o = old.get(path);
                if (!o || o.size !== e.size || o.version !== e.version || o.modifiedTime !== e.modifiedTime) puts.push(request(files.put({ path, ...e })));
                old.delete(path);
            }
            for (const path of old.keys()) puts.push(request(files.delete(path)));
            puts.push(request(kv.put({ key: 'token', value: state.token ?? null })));
            puts.push(request(kv.put({ key: 'songs', value: state.songs || {} })));
            puts.push(request(kv.put({ key: 'hashes', value: state.hashes || {} })));
            puts.push(request(kv.put({ key: 'saved', value: true })));
            if (inputs) {
                const rows = tx.objectStore(INPUTS);
                for (const path of inputs.drop) puts.push(request(rows.delete(path)));
                for (const row of inputs.put) puts.push(request(rows.put(row)));
            }
            await Promise.all(puts);
            await done;
        },
        /** One value of the `kv` table by key (the tree sync baseline of a location), or null. */
        async getKv(key) {
            const d = await open();
            const row = await request(d.transaction([KV], 'readonly').objectStore(KV).get(key));
            return row ? row.value : null;
        },
        async putKv(key, value) {
            const d = await open();
            const tx = d.transaction([KV], 'readwrite');
            const done = new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
            done.catch(() => {});
            tx.objectStore(KV).put({ key, value });
            await done;
        },
        /** Every row of the `kv` table: [{ key, value }] (moving the library carries them to the new place's cache). */
        async allKv() {
            const d = await open();
            return request(d.transaction([KV], 'readonly').objectStore(KV).getAll());
        },
        /** Removes one value of the `kv` table (the conversion manifest when an undo has finished). */
        async deleteKv(key) {
            const d = await open();
            const tx = d.transaction([KV], 'readwrite');
            const done = new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
            done.catch(() => {});
            tx.objectStore(KV).delete(key);
            await done;
        },
        close() { try { db?.close(); } catch { /* already closed */ } db = null; },
    };
}

const EMPTY = Object.freeze([]);

/**
 * @param deps.storage    flag storage (getItem); default localStorage
 * @param deps.indexedDB, deps.IDBKeyRange   injected factory for tests; default the globals
 * @param deps.readPack   pack reader for the merge; default the range-read reader
 * @param deps.createStore   tests only: returns the store to read (default the IndexedDB adapter)
 * @param deps.hashFile   async (path, entry) -> sha256; default reads the file from the store
 * @param deps.nativeRead  the native read (libraryReadNative.js nativeRead): default that one (it is null outside the app); null: never; tests pass a stand-in
 */
export function createFolderLibrary({ storage, indexedDB: factory, IDBKeyRange: range, readPack, hashFile, cacheName, createStore, deviceId, openRemote = null, deviceSync, nativeRead = defaultNativeRead } = {}) {
    let store = null, cache = null, state = null, started = null;
    let keptInputs = null, storedInputPaths = null;   // the native read's saved inputs per song folder (valid ones), and every path that has a row
    // Online-only (storage/onlineOnly.js): `raw` is this device's bytes and what tree sync works on; `store` is the view that also shows the files
    // kept in the cloud only (storage/cloudOnlyView.js). `cloud` caches which files those are, from the current sync location's baseline.
    let raw = null, cloud = null;
    const CURRENT_LOCATION_KEY = TREE_CURRENT_KEY;
    let views = new Map(), roots = [], issues = [], unfiled = [], lastState = null;
    let rootIndex = { of: null, map: new Map() };   // roots by path, for filesStateNow (rebuilt when the tree is read again)
    const pendingPaths = new Set();
    const viewCache = new Map();
    const versions = new Map();   // mapping file path -> version this session last wrote or saw, for ifVersion
    const opened = new Map();   // song path -> { songJson: { doc, version } | null }: what the song's files were when it opened (the ifVersion base of every later write)
    const on = () => isFolderLibraryEnabled();

    const baseFor = (path) => {
        const o = opened.get(path);
        return o ? { opened: true, songBaseline: { get: () => o.songJson, set: (v) => { o.songJson = v; } } } : {};
    };

    /** Opens the library's own store (not the tree read) once; the library records (`_library/`) are read and written through it. */
    let opening = null;
    function ensureStore() {
        if (store) return Promise.resolve(store);
        if (!opening) {
            opening = (async () => {
                // createStore may be async (libraryLocation.js: the app's folder or IndexedDB); a store in a folder keeps its own cache table
                const made = await (createStore ? createStore() : createIndexedDbStore({ indexedDB: factory, IDBKeyRange: range }));
                cache = createCacheTable({ indexedDB: factory, IDBKeyRange: range, name: made.cacheName || cacheName });
                await made.open({ create: true });
                state = await cache.load();
                keptInputs = null; storedInputPaths = null;
                if (!state) { const moved = await cache.getKv(MOVED_HASHES_KEY); if (moved) state = { hashes: moved }; }   // just moved here: only the score hashes
                raw = made;
                store = createCloudOnlyView(made, { cloudFiles, fetch: fetchOne, removeCloudOnly });
                return store;
            })().finally(() => { opening = null; });
        }
        return opening;
    }

    // ---- online-only (storage/onlineOnly.js) ----
    /** Files kept in the cloud only: Map path -> { size }, from the current location's baseline. */
    async function cloudFiles() {
        if (cloud) return cloud.files;
        const location = await cache.getKv(CURRENT_LOCATION_KEY);
        const base = location ? await cache.getKv(treeBaselineKey(location)) : null;
        const files = new Map(Object.entries(base?.files || {}).filter(([, b]) => b?.l === CLOUD_ONLY).map(([p, b]) => [p, { size: b.size || 0, r: b.r }]));
        cloud = { location, files };
        return files;
    }
    /** This device's sync location, opened without asking : { remote, location } or null. */
    const openLocation = async () => (openRemote ? openRemote() : (await import('./syncBackend.js')).openSyncLocation());
    /** Opening a cloud-only file: brought down from the current location, written here, and recorded in its baseline. */
    // `folderLibrary:cloudFetch` events ({ phase: 'start' | 'done' | 'error', path, message }) let the app say that a file is downloading, and why it could not
    const sayFetch = (phase, path, message = '') => { try { globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:cloudFetch', { detail: { phase, path, message } })); } catch { /* no events here (tests) */ } };
    const fetching = new Map();   // path -> the download in flight, so opening a file while its song downloads takes one download
    let fetchChain = Promise.resolve();   // one download at a time: each one reads and writes the sync baseline, so two at once could lose an update (the library reads several songs at once)
    function fetchOne(path, { quiet = false } = {}) {
        if (!fetching.has(path)) {
            const run = fetchChain.then(() => fetchOneNow(path, { quiet }));
            fetchChain = run.catch(() => {});
            fetching.set(path, run.finally(() => fetching.delete(path)));
        }
        return fetching.get(path);
    }
    async function fetchOneNow(path, { quiet = false } = {}) {
        const say = quiet ? () => {} : sayFetch;
        await cloudFiles();
        const location = cloud.location;
        say('start', path);
        try {
            let place = null;
            try { place = await openLocation(); } catch { place = null; }
            if (!place?.remote) throw new CloudOnlyError('This file is in your cloud library. Connect to the internet to open it.', { path, offline: true });
            if (place.location !== location) throw new CloudOnlyError('This file is in the cloud location you synced with before. Sync with it again to open it.', { path });
            const key = treeBaselineKey(location);
            const out = await fetchCloudOnly({ local: raw, remote: place.remote, baseline: (await cache.getKv(key)) || emptyBaseline(), path });
            await cache.putKv(key, out.baseline);
            cloud = null;
            say('done', path);
            return out.bytes;
        } catch (err) { say('error', path, err?.message || 'It could not be downloaded.'); throw err; }
    }

    /**
     * Moves a file kept in the cloud only (online-only) inside the cloud: copied on the service's side (no bytes through the device), checked, recorded in the
     * baseline under its new path, then the original goes (only while it is still the version the baseline knows). Nothing is written here. A stop after the
     * copy leaves both paths known, so the next sync changes nothing and a second run continues.
     */
    async function moveCloudOnly(from, to) {
        await cloudFiles();
        const location = cloud.location;
        if (!location) throw new CloudOnlyError('This library does not sync, so a file kept in the cloud cannot be moved.', { path: from });
        const key = treeBaselineKey(location);
        const before = await cache.getKv(key);
        const b = before?.files?.[from];
        if (b?.l !== CLOUD_ONLY) throw new CloudOnlyError('This file is not kept in the cloud only.', { path: from });
        let place = null;
        try { place = await openLocation(); } catch { place = null; }
        if (!place?.remote) throw new CloudOnlyError('This file is in your cloud library. Connect to the internet to move it.', { path: from, offline: true });
        if (place.location !== location) throw new CloudOnlyError('This file is in the cloud location you synced with before. Sync with it again to move it.', { path: from });
        // a store with no copy on the service's side: the bytes pass through once and are not kept here
        const made = typeof place.remote.copy === 'function' ? await place.remote.copy(from, to, { ifVersion: null })
            : await (async () => { const bytes = await place.remote.read(from); const w = await place.remote.write(to, bytes, { ifVersion: null }); return { version: w.version, size: bytes.byteLength }; })();
        if ((made.contentHash && made.sourceHash && made.contentHash !== made.sourceHash) || (b.size && made.size && made.size !== b.size)) {
            await place.remote.delete(to, { ifVersion: made.version }).catch(() => {});
            throw new CloudOnlyError('The copy in the cloud could not be verified; the original was kept.', { path: from });
        }
        const withCopy = (await cache.getKv(key)) || emptyBaseline();
        await cache.putKv(key, { ...withCopy, files: { ...withCopy.files, [to]: { l: CLOUD_ONLY, r: made.version, size: made.size || b.size || 0 } } });
        cloud = null;
        await place.remote.delete(from, { ifVersion: b.r });
        const after = (await cache.getKv(key)) || emptyBaseline();
        const files = { ...after.files };
        delete files[from];
        await cache.putKv(key, { ...after, files });
        cloud = null;
        return { version: cloudOnlyVersion(made.version) };
    }

    // ---- pack summaries (online-only): what the list reads from a pack, kept per path so a pack can stay in the cloud ----
    // { l: the local version it was read from, r: the cloud version it describes, summary }. Valid for a cloud-only pack when r is the
    // baseline's cloud version; a sync that sees a new cloud version reads the summary again (range reads of the cloud copy).
    const PACK_SUMMARY = (path) => `packSummary:${path}`;
    const basePackReader = () => readPack || createPackSummaryReader();
    async function rememberPackSummary(path, entry) { try { await cache.putKv(PACK_SUMMARY(path), entry); } catch { /* the next refresh reads it again */ } }
    /** The merge's pack reader: a cloud-only pack from its cached summary (brought down when there is none yet, never dropped); any other read is remembered. */
    function packReader() {
        const base = basePackReader();
        return async (st, info) => {
            const location = cloud?.location ?? (await cache.getKv(CURRENT_LOCATION_KEY));
            const b = location ? (await cache.getKv(treeBaselineKey(location)))?.files?.[info.path] : null;
            if (isCloudOnlyVersion(info.version)) {
                const c = await cache.getKv(PACK_SUMMARY(info.path));
                if (c && b?.r != null && c.r === b.r) return c.summary;
                await fetchOne(info.path);   // no summary for this cloud version yet: the pack comes down once, so the song stays in the list
                const here = await raw.stat(info.path);
                const summary = await base(raw, { ...info, size: here.size, version: here.version });
                const after = (await cache.getKv(treeBaselineKey(location)))?.files?.[info.path];
                await rememberPackSummary(info.path, { l: here.version, r: after?.r ?? null, summary });
                return summary;
            }
            const summary = await base(st, info);
            const c = await cache.getKv(PACK_SUMMARY(info.path));
            const r = b && b.l === info.version ? b.r : null;   // the cloud holds these same bytes
            if (!c || c.l !== info.version || c.r !== r) await rememberPackSummary(info.path, { l: info.version, r, summary });
            return summary;
        };
    }
    /** A cloud-only file removed in the library (a delete the person asked for): the next sync removes it in the cloud too. Read fresh, so a baseline reset meanwhile (undo) is never turned into removals. */
    async function removeCloudOnly(path) {
        const location = await cache.getKv(CURRENT_LOCATION_KEY);
        if (!location) return;
        const key = treeBaselineKey(location);
        const base = await cache.getKv(key);
        if (base?.files?.[path]?.l !== CLOUD_ONLY) { cloud = null; return; }
        await cache.putKv(key, { ...base, files: { ...base.files, [path]: { ...base.files[path], l: 'removed-here' } } });
        cloud = null;
    }
    // ---- score hashes (online-only): the list matches loose scores and book PDFs to song.json by hash; kept per path like pack summaries ----
    // { l: the local version it was hashed from, r: the cloud version it describes, sha256 }
    const SCORE_HASH = (path) => `scoreHash:${path}`;
    const hashBytesOf = (path, entry, st) => (hashFile ? hashFile(path, entry) : st.read(path).then((b) => sha256(b)));
    /** The merge's and reconcile's hasher: a cloud-only score from its cached hash (brought down when there is none yet, never dropped); any other hash is remembered. */
    function scoreHasher() {
        return async (path, entry = {}) => {
            const location = cloud?.location ?? (await cache.getKv(CURRENT_LOCATION_KEY));
            const b = location ? (await cache.getKv(treeBaselineKey(location)))?.files?.[path] : null;
            const c = await cache.getKv(SCORE_HASH(path));
            if (entry.cloudOnly || isCloudOnlyVersion(entry.version)) {
                if (c && b?.r != null && c.r === b.r) return c.sha256;
                await fetchOne(path);   // no hash for this cloud version yet: the file comes down once, so the song keeps its tab
                const here = await raw.stat(path);
                const sha = await hashBytesOf(path, { ...entry, version: here.version, size: here.size }, raw);
                const after = (await cache.getKv(treeBaselineKey(location)))?.files?.[path];
                try { await cache.putKv(SCORE_HASH(path), { l: here.version, r: after?.r ?? null, sha256: sha }); } catch { /* read again next time */ }
                return sha;
            }
            const sha = await hashBytesOf(path, entry, store);
            const r = b && b.l === entry.version ? b.r : null;
            if (isHashedPath(path) && (!c || c.l !== entry.version || c.r !== r || c.sha256 !== sha)) { try { await cache.putKv(SCORE_HASH(path), { l: entry.version, r, sha256: sha }); } catch { /* next time */ } }
            return sha;
        };
    }
    /** After a sync: a score or book PDF left in (or changed in) the cloud only is hashed from the cloud copy (read, not kept), so the list keeps it. */
    /**
     * After a sync, for each file it left (or that changed) in the cloud only: a pack has its summary read again from the cloud copy (range reads, not
     * the whole pack), and a loose score or book PDF is read to cache its hash (the list matches scores to song.json by hash; the bytes are not kept).
     * One file at a time, with progress ({ phase: 'details', current, total, name }), since a large library has many.
     */
    const DETAIL_READS = 6;
    async function readCloudDetails(remote, out, onProgress = () => {}, shouldStop = () => false) {
        const todo = out.report.entries.filter((e) => e.change === 'listed' && (isPackPath(e.path) || isHashedPath(e.path)) && out.baseline.files?.[e.path]?.l === CLOUD_ONLY);
        if (!todo.length) return;
        const base = basePackReader();
        // Several at a time: each read is a few network round trips, so one after another a big library takes very long
        let next = 0;
        let done = 0;
        const one = async (e) => {
            const b = out.baseline.files[e.path];
            try {
                if (isPackPath(e.path)) await rememberPackSummary(e.path, { l: null, r: b.r, summary: await base(remote, { path: e.path, size: b.size, version: b.r }) });
                else await cache.putKv(SCORE_HASH(e.path), { l: null, r: b.r, sha256: await hashBytesOf(e.path, { path: e.path, size: b.size, version: b.r }, remote) });
            } catch { /* the next refresh brings it down to read it */ }
            onProgress({ phase: 'details', current: ++done, total: todo.length, name: e.path });
        };
        await Promise.all(Array.from({ length: Math.min(DETAIL_READS, todo.length) }, async () => {
            while (next < todo.length) {
                if (shouldStop()) return;   // what is not read here is read by the next refresh, which brings the file down to read it
                await one(todo[next++]);
            }
        }));
        if (shouldStop()) return;
        onProgress({ phase: 'details', current: todo.length, total: todo.length, name: '' });
    }
    /** "Keep all files on device" off (the old library's switch, the same key): online-only. Off with no storage (tests, and before the app sets it). */
    const onlineOnlyOn = () => { const st = storage === undefined ? safeStorage() : storage; try { return Boolean(st) && st.getItem('majestictab_sync_hybrid') !== '0'; } catch { return false; } };
    /**
     * What a sync carries besides songs (folderLibraryDeviceSync.js): search providers and SoundFonts, with this device's own stores. `deviceSync`:
     * { deps } (tests), null (none), or unset: this device's stores in a browser or the app, none elsewhere (node).
     */
    let deviceSyncLoaded = null;
    async function deviceSyncOf() {
        if (deviceSync === null) return null;
        if (!deviceSyncLoaded) {
            deviceSyncLoaded = (async () => {
                if (deviceSync === undefined && (typeof window === 'undefined' || !globalThis.indexedDB)) return null;
                const mod = await import('./folderLibraryDeviceSync.js');
                return { mod, deps: deviceSync?.deps || await mod.defaultDeviceDeps() };
            })().catch((err) => { console.warn('[sync] settings and SoundFonts are not synced on this device', err); return null; });
        }
        return deviceSyncLoaded;
    }
    /**
     * What this device keeps whole: pinned songs, songs in setlists, and the SoundFonts it has selected. For a sync (`downloaded`), also every song whose
     * files are all here (opened, so downloaded whole: openSong): a file that reaches it later comes down too, so a song is never left partly here. Remove
     * local copies does not count those, so it can still free them.
     */
    async function currentKeepRule({ downloaded = false } = {}) {
        const ds = await deviceSyncOf();
        const extra = downloaded ? downloadedRoots() : [];
        return keepRule({ keepRoots: [...(await keepRoots()), ...extra], keepPrefixes: ds ? ds.mod.keptFontPrefixes(ds.deps) : [] });
    }
    /** Song folders whose files are all on this device (at least one file that can stay in the cloud, none kept in the cloud only), from the last read of the tree. */
    function downloadedRoots() {
        return roots.filter((r) => r.kind !== 'book').filter((r) => {
            const files = (r.files || []).filter((f) => canBeCloudOnly(f.path));
            return files.length > 0 && !files.some((f) => isCloudOnlyVersion(f.version));
        }).map((r) => r.path);
    }
    /** The folders this device keeps whole: pinned songs and songs in setlists. */
    async function keepRoots() {
        const pinned = [...views.values()].filter((v) => v.pinned).map((v) => v.path);
        let lists = [];
        try { lists = (await listRecords(raw, 'setlist')).records.map((r) => r.doc).filter(Boolean); } catch { lists = []; }
        return [...pinned, ...lists.flatMap((l) => (l.entries || []).map((e) => e.path))];
    }

    // The first read of a library (a new install, or a folder this device has not read before) can take a while on a large one, so it says how far it is
    // (`folderLibrary:reading` events { phase: 'start' | 'progress' | 'done', current, total }; total is 0 until the songs are being read) and lists the
    // songs already read as it goes. A later read keeps the list it has until the new one is complete.
    let reading = null;
    const SONG_READS_AT_ONCE = 6;
    let readTask = null;   // the background task of the first read (Android and iOS), once it has started
    let taskDue = false, nativeActive = false;
    const startJsTask = () => {
        if (readTask) return;
        const android = startBackgroundTask({ id: 'library-read', kind: 'library', title: 'Reading your library', indeterminate: true }), ios = startIosBackgroundTask();
        readTask = { update: (o) => { android.update(o); ios.update(o); }, end: (...a) => { android.end(...a); ios.end(...a); } };
    };
    const sayReading = (phase) => { if (phase === 'progress' && reading?.total) readTask?.update({ detail: `${reading.current.toLocaleString()} of ${reading.total.toLocaleString()} songs`, percent: (100 * reading.current) / reading.total, indeterminate: false }); try { globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:reading', { detail: { phase, ...(reading || { current: 0, total: 0 }) } })); } catch { /* no events here (tests) */ } };

    async function refreshNow() {
        await ensureStore();
        const firstRead = !lastState;
        if (firstRead) { reading = { current: 0, total: 0 }; sayReading('start'); }
        // On Android and iPhone a long first read goes on in the background with a progress notification, as a sync or a stem split does
        // (utils/androidBackgroundTask.js, utils/iosBackgroundTask.js; nothing elsewhere). Only when it is still running after a couple of seconds, so a small library posts none.
        // A native read (libraryReadNative.js) holds its own task and moves it from its own thread, so the page's goes only to a read the page does itself.
        taskDue = false; nativeActive = false;
        const startTask = firstRead ? setTimeout(() => { taskDue = true; if (!nativeActive) startJsTask(); }, 2000) : null;
        let failed = null;
        try { await readTree(firstRead); } catch (err) { failed = err; throw err; } finally {
            if (firstRead) {
                clearTimeout(startTask);
                const total = reading.total;
                sayReading('done'); reading = null;
                readTask?.end(failed ? 'error' : 'done', failed ? 'The library could not be read' : `${total.toLocaleString()} ${total === 1 ? 'song' : 'songs'} in your library`);
                readTask = null;
            }
        }
    }

    /**
     * The read done natively, or false when it is not (no native read here, a cloud-only file in the library, a library the native side cannot read whole): the page
     * then reads as before. A song folder it cannot read exactly is read here with `loadSongView`, so what the list shows is the same either way.
     */
    async function readTreeNatively(firstRead) {
        if (!nativeRead || hashFile || readPack) return false;   // a stand-in hasher or pack reader is the page's own read (tests)
        try { const st = storage === undefined ? safeStorage() : storage; if (st?.getItem('majestictab_native_read') === '0') return false; } catch { /* no storage: on */ }   // a switch for finding out which read a problem is in; this device only
        const place = nativePlaceOf(store?.libraryPlace);
        if (!place || (await cloudFiles()).size) return false;   // a file kept in the cloud only is read from its cached hash and summary, by the page
        nativeActive = true;
        let result = null;
        const songs = new Map();
        const known = {};
        // What an earlier read left for each song folder is not read again while the folder's fingerprint is the same, nor is a view the page holds
        if (!keptInputs) {
            keptInputs = new Map(); storedInputPaths = new Set();
            try {
                for (const row of await cache.loadInputs()) { storedInputPaths.add(row.path); if (row.format === NATIVE_INPUTS_FORMAT) keptInputs.set(row.path, row); }
            } catch (err) { console.warn('[library] the saved song inputs could not be read', err); }
        }
        for (const [p, c] of keptInputs) known[p] = c.fingerprint;
        for (const [p, c] of viewCache) known[p] = c.fingerprint;
        const pending = { put: [], keep: new Set() };
        const onEvent = (m) => {
            if (m.type === 'reconciled') {
                result = m.result;
                if (firstRead) { reading.total = result.roots.filter((r) => !r.hidden && r.kind !== 'both-markers').length; sayReading('progress'); }
            } else if (m.type === 'song') songs.set(m.path, m);
            else if (m.type === 'progress' && firstRead) { reading.current = m.done; sayReading('progress'); }
        };
        let finish = null;
        try { finish = await nativeRead(place, state, known, onEvent); } catch (err) { console.warn('[library] the native read failed, reading in the page', err); }
        if (finish?.status !== 'done' || !result) {
            // not read natively (or stopped when iOS ended its task): the page reads it all
            nativeActive = false;
            if (taskDue) startJsTask();
            if (firstRead) reading.current = 0;
            return false;
        }
        state = { ...result.state, hashes: finish.hashes };
        result.state = state;   // one table, which a song read here goes on filling, as in the page's own read
        // the count the person sees came from the native side, song by song; the merge here is quick and does not count again
        // A folder Rust did not read again is served from what was saved for it, if that was read at this fingerprint and with the same books around it; if not, the page reads it
        const load = async (r, ctx) => {
            const fresh = songs.get(r.path)?.inputs || null;
            const book = bookPrintOf(ctx.bookRoot, ctx.albumBookRoots);
            const old = keptInputs.get(r.path);
            const saved = !fresh && old && old.fingerprint === r.fingerprint && old.book === book ? old : null;
            if (fresh) pending.put.push({ path: r.path, fingerprint: r.fingerprint, book, format: NATIVE_INPUTS_FORMAT, inputs: fresh });
            else if (saved) pending.keep.add(r.path);
            return loadSongView(store, r, { ...ctx, inputs: fresh || saved?.inputs || null });
        };
        const before = { kept: keptInputs, stored: storedInputPaths };
        await finishTree(result, load, scoreHasher(), firstRead, false, pending);
        const next = new Map();
        for (const p of pending.keep) next.set(p, before.kept.get(p));
        for (const row of pending.put) next.set(row.path, row);
        keptInputs = next; storedInputPaths = new Set(next.keys());
        await rememberNativeDetails(result, songs);
        return true;
    }

    /** What the page's own read keeps as it goes, so a file that later stays in the cloud only keeps its place in the list: each score's hash and each pack's summary, per path. */
    async function rememberNativeDetails(result, songs) {
        const location = await cache.getKv(CURRENT_LOCATION_KEY);
        const baseFiles = location ? (await cache.getKv(treeBaselineKey(location)))?.files : null;
        for (const r of result.roots) {
            const got = songs.get(r.path)?.inputs;
            for (const f of r.files || []) {
                const b = baseFiles?.[f.path];
                const rv = b && b.l === f.version ? b.r : null;
                if (isHashedPath(f.path)) {
                    const sha = state.hashes?.[`${f.path}\u0000${f.size}\u0000${f.version}`];
                    const c = sha ? await cache.getKv(SCORE_HASH(f.path)) : null;
                    if (sha && (!c || c.l !== f.version || c.r !== rv || c.sha256 !== sha)) { try { await cache.putKv(SCORE_HASH(f.path), { l: f.version, r: rv, sha256: sha }); } catch { /* next time */ } }
                }
                const pack = got?.packs?.find((p) => p.rel === f.rel && p.summary);
                if (pack) {
                    const c = await cache.getKv(PACK_SUMMARY(f.path));
                    if (!c || c.l !== f.version || c.r !== rv) await rememberPackSummary(f.path, { l: f.version, r: rv, summary: pack.summary });
                }
            }
        }
    }

    async function readTree(firstRead) {
        if (await readTreeNatively(firstRead)) return;
        const hash = scoreHasher();
        const result = await reconcile(store, { state, hashFile: hash });
        state = result.state;
        await finishTree(result, (r, ctx) => loadSongView(store, r, ctx), hash, firstRead);
    }

    /** From a reconcile to the list: every song folder's view (read by `load`, a few at once), the view cache and the state saved. */
    async function finishTree(result, load, hash, firstRead, counting = true, pending = null) {
        const reader = packReader();
        const byPath = new Map(result.roots.map((r) => [r.path, r]));
        const booksOfAlbum = new Map();   // album folder -> its book roots (`<Album>/Books/<name>`)
        for (const b of result.roots) {
            if (b.kind !== 'book') continue;
            const m = /^(.*)\/Books\/[^/]+$/.exec(b.path);
            if (m) (booksOfAlbum.get(m[1]) || booksOfAlbum.set(m[1], []).get(m[1])).push(b);
        }
        const next = new Map();
        if (firstRead) { views = next; reading.total = result.roots.filter((r) => !r.hidden && r.kind !== 'both-markers').length; sayReading('progress'); }   // `next` is listed as it fills
        let lastSaid = Date.now();
        // A few songs are read at once: each is its own folder and file reads (a pack, song.json, a hash), which on a large library, a network drive or a
        // cloud folder spend most of their time waiting. They share only the view cache and the hash table, both keyed by path.
        const todo = result.roots.filter((r) => !r.hidden && r.kind !== 'both-markers');
        let at = 0, failure = null;
        const readOne = async (r) => {
            const bookRoot = r.parentBook ? byPath.get(r.parentBook) : null;
            // an album song can name a page range of its album's tab book (`<Album>/Books/<name>/`)
            const albumBookRoots = !r.parentBook && r.kind !== 'book' ? booksOfAlbum.get(r.path.slice(0, r.path.lastIndexOf('/'))) || [] : [];
            const { view } = await load(r, { readPack: reader, cache: viewCache, bookRoot, albumBookRoots, hashFile: hash, hashes: state.hashes });
            next.set(r.path, view);
            if (firstRead && counting && ++reading.current && Date.now() - lastSaid > 400) { lastSaid = Date.now(); sayReading('progress'); }
        };
        const worker = async () => {
            while (!failure && at < todo.length) {
                try { await readOne(todo[at++]); } catch (err) { failure ||= { err }; }
            }
        };
        await Promise.all(Array.from({ length: Math.min(SONG_READS_AT_ONCE, todo.length) }, worker));
        if (failure) throw failure.err;
        for (const p of [...viewCache.keys()]) if (!byPath.has(p)) viewCache.delete(p);
        await cache.save(state, pending && { put: pending.put, drop: [...storedInputPaths].filter((p) => !pending.keep.has(p) && !pending.put.some((r) => r.path === p)) });
        // the views in the order of the tree, however the reads finished
        views = new Map(todo.map((r) => [r.path, next.get(r.path)])); roots = result.roots; issues = result.issues; unfiled = result.unfiled; lastState = result.state;
        pendingPaths.clear();
    }

    return {
        get enabled() { return on(); },
        /** How far the first read of the library is: { current, total } (total 0 while the folders are still being listed), or null when none is running. */
        readingProgress() { return reading ? { ...reading } : null; },
        /** Where this library lives: { kind: 'folder', root } or { kind: 'app-storage' }; null before the store is opened. */
        place() { return store?.libraryPlace || (store ? { kind: 'app-storage', root: null } : null); },
        /** The open store (for moving the library: libraryLocation.moveLibrary). Null before it is opened. */
        currentStore() { return store; },
        /** The open store without the cloud-only view: only the files on this device (moving the library copies these, and never downloads). */
        localStore() { return raw; },
        /** Opens the stores and reads the tree. Does nothing where this device keeps no library. Calls in progress are shared. */
        refresh() {
            if (!on()) return Promise.resolve(false);
            if (!started) started = refreshNow().then(() => true).finally(() => { started = null; });
            return started;
        },
        /** Songs and books, as merged views, ordered by path. Empty where this device keeps no library or before the first refresh. */
        listSongs() { return on() ? [...views.values()].sort((a, b) => (a.path < b.path ? -1 : 1)) : EMPTY; },
        getSong(path) { return on() ? views.get(path) ?? null : null; },
        /** Bytes of one file in the library (read only). Null where this device keeps no library or before the first refresh. */
        /**
         * A file's bytes. A file kept in the cloud only (online-only) is brought down first, with `folderLibrary:cloudFetch` events (fetchOne).
         */
        async readFile(path) { return on() && store ? store.read(path) : null; },
        /** A range-read byte source over one file, `{ name, size, read(start, end) }`, so an archive is opened in place and never read whole. Null where this device keeps no library, before the first refresh or for a missing file. */
        async fileSource(path) {
            if (!on() || !store) return null;
            const entry = await store.stat(path);
            return entry ? { name: path.slice(path.lastIndexOf('/') + 1), ...storeSource(store, path, entry.size) } : null;
        },
        /**
         * Takes the ifVersion base of a path song's writes: the version of every file under its sync folders and of song.json, as they are now (call when the song opens;
         * a call again re-bases, so an edit made elsewhere since is accepted). A file not listed here did not exist then. Null where this device keeps no library or for an unknown song.
         */
        async noteOpened(path) {
            if (!on() || !store || !views.has(path)) return null;
            for (const k of [...versions.keys()]) if (k.startsWith(`${path}/`)) versions.delete(k);
            for (const e of await store.list(`${path}/`)) {
                const rel = e.path.slice(path.length + 1);
                if (/\/sync\/[^/]+$/.test(e.path) || isTextTabRel(rel)) versions.set(e.path, e.version);   // mappings, and text tabs (edited in place)
            }
            let songJson = null;
            try { const s = await readSongJson(store, path); if (s?.doc && !s.readOnly) songJson = { doc: s.doc, version: s.version }; } catch { songJson = null; }
            opened.set(path, { songJson });
            return true;
        },
        /**
         * Writes one recording's mapping for one score of a path song (see folderLibraryWrite.js), then reads the tree again so the merged view has it.
         * Null where this device keeps no library, before the first refresh or for an unknown song. Resolves { ok } or { ok: false, reason }.
         */
        async writeMapping(path, req) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeMappingFile(store, view, req, versions, baseFor(path));
            if (out.ok) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /**
         * Saves the text of a loose text tab (id `file:<name>`) into its file, in place. The write is conditional on the version the file had when the song opened
         * (noteOpened), so a change made elsewhere since is never overwritten: { ok: false, reason: 'conflict' }. Null where this device keeps no library or for an unknown song or tab.
         */
        async saveTextTab(path, id, bytes) {
            const view = on() && store ? views.get(path) : null;
            if (!view || !isTextTabId(id) || !(view.scores || []).some((s) => s.sha256 === id)) return null;
            const full = `${path}/${id.slice(5)}`;
            const base = versions.has(full) ? versions.get(full) : (await store.stat(full))?.version;
            if (base == null) return { ok: false, reason: 'missing' };
            let written;
            try { written = await store.write(full, bytes, { ifVersion: base }); } catch (err) { if (err instanceof ConflictError) return { ok: false, reason: 'conflict' }; throw err; }
            versions.set(full, written.version);
            if (started) await started.catch(() => {});
            await this.refresh();
            return { ok: true, version: written.version };
        },
        /** Writes a newer version of a score over its file in a path song (see replaceScoreFile). Null where this device keeps no library or for an unknown song. */
        async replaceScore(path, req, { reread = true } = {}) {   // reread false: the caller changes several and calls refresh() once
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await replaceScoreFile(store, path, req);
            if (out.ok) versions.set(`${path}/${req.rel}`, out.version);
            if (out.ok && out.changed && reread) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /** Chooses or clears the recording for a role in a path song's song.json `selected`. Null where this device keeps no library. */
        async setSelected(path, req, { reread = true } = {}) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeSelected(store, view, req, baseFor(path));
            if (out.ok && reread) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /** Pins or unpins a path song (`pinned` in its song.json, see writePinned), then reads the tree again so the lists show it. Null where this device keeps no library or for an unknown song. */
        async setPinned(path, pinned) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writePinned(store, view, pinned === true, baseFor(path));
            if (out.ok) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /** Makes a score (by sha256) the default tab of a path song (see writeDefaultTab), then reads the tree again. Null where this device keeps no library or for an unknown song. */
        async setDefaultTab(path, sha256) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeDefaultTab(store, view, sha256, baseFor(path));
            if (out.ok) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /** Sets the tuning of a path song's PDF or text tab (see writeTabTuning), then reads the tree again. Null where this device keeps no library or for an unknown song. */
        async setTabTuning(path, req) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeTabTuning(store, view, req, baseFor(path));
            if (out.ok) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /** Links a MIDI file to a path song's text or PDF tab, or removes it with null (see writeSynthMidi), then reads the tree again. Null where this device keeps no library or for an unknown song. */
        async setSynthMidi(path, midi) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeSynthMidi(store, view, midi, baseFor(path));
            if (out.ok) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /** Sets the track number and year of a path song (`song` in its song.json, see writeSongFacts), then reads the tree again. Null where this device keeps no library or for an unknown song. */
        async setSongFacts(path, req) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeSongFacts(store, view, req, baseFor(path));
            if (out.ok) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /**
         * Writes names (title, artist, album that song.json already carries; see writeSongFacts `names`) into several songs, then reads the tree once. `items` is [{ path, names }].
         * Each write is ifVersion-checked like every song.json write. Resolves { ok, done: [path], failed: [{ path, error }] }; null where this device keeps no library.
         */
        async setSongNames(items) {
            if (!on() || !store) return null;
            const done = [], failed = [];
            for (const { path, names, year } of items) {   // year: an album's year, written to each song (undefined leaves it)
                const view = views.get(path);
                if (!view) { failed.push({ path, error: 'unknown song' }); continue; }
                try {
                    const out = await writeSongFacts(store, view, { names, year }, baseFor(path));
                    if (out.ok) done.push(path); else failed.push({ path, error: out.reason });
                } catch (err) { failed.push({ path, error: err?.message || String(err) }); }
            }
            if (done.length) { if (started) await started.catch(() => {}); await this.refresh(); }
            return { ok: failed.length === 0, done, failed };
        },
        /** Fills the year and MusicBrainz ids of a path song in its song.json (see writeSongMusicBrainz; never replaces a value that is there), then reads the tree again only when something was written. Null where this device keeps no library. */
        async setSongMusicBrainz(path, req) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeSongMusicBrainz(store, view, req, baseFor(path));
            if (out.ok && (out.wrote.year || out.wrote.ids.length || out.wrote.trackNumber || out.wrote.length || out.wrote.disc)) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /**
         * Adds music: a new song folder or a score for a song already here, a .mpak kept as it is, or a song with no tab yet (song.json only); see storage/songFolderAdd.js.
         * The tree is read again after anything was written. Returns the writer's result (path, added scores by sha256, defaultTab) or null where this device keeps no library.
         */
        async addMusic(req, { reread = true } = {}) {   // reread false: the caller adds several and calls refresh() once
            if (!on()) return null;
            if (started) await started.catch(() => {});
            if (!lastState) await this.refresh();   // never read yet: the folders already there are needed to find the song
            const known = [...views.keys(), ...pendingPaths];
            const target = views.get(req.path || songFolderFor(req.song || {}, known).path);
            if (req.path && !target) return { ok: false, reason: 'unknown-song', path: req.path, added: [], skipped: [] };
            // a text tab's id is its name; its bytes' hash is `hash`. A folder not read yet (made since the last read, or new) is hashed by the writer (null)
            const have = target && !pendingPaths.has(target.path) ? (target.scores || []).flatMap((x) => [x.sha256, x.hash]).filter(Boolean) : null;
            const out = await addToSongFolder(await ensureStore(), { ...req, known, have });
            if (out.ok && !reread) pendingPaths.add(out.path);   // folders made since the last read, so a second add of the same name finds them (cleared when the tree is read)
            if (reread && out.ok && (out.created || out.added.length || out.pack?.added || !views.has(out.path))) await this.refresh();
            return out;
        },
        /** Adds an audio file to a path song (a file in the song folder and a recordings entry in song.json; see writeAudio). Null where this device keeps no library. */
        async addAudio(path, req, { reread = true } = {}) {   // reread false: the caller adds several and calls refresh() once
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeAudio(store, view, req, baseFor(path));
            if (out.ok && reread) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /**
         * Adds a set of stems to a path song as a stem group folder with stems.json (see writeStemGroup). The tree is read again after anything was written, also after a half-made add
         * (the result says what is there), so the merged view shows it. Null where this device keeps no library.
         */
        async addStems(path, req) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeStemGroup(store, view, req);
            if (out.ok || out.partial) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        // ---- library records (`_library/`), to this library's own store; each call is null where this device keeps no library ----
        /** Records an open of a path song in this device's `_library/recents` file (newest first, one entry per path, the last 15). */
        async recordOpen(path, sha256 = null) {
            if (!on() || !path) return null;
            return recordOpen(await ensureStore(), deviceId || deviceName(), { path, sha256: sha256 || null });
        },
        /** Removes a path from THIS device's recents file only. { entry } (null when this device had no such entry) or null where this device keeps no library. */
        async removeRecent(path) {
            if (!on() || !path) return null;
            return removeRecent(await ensureStore(), deviceId || deviceName(), path);
        },
        /** Empties THIS device's recents file only. { entries } (what was there) or null where this device keeps no library. */
        async clearRecents() {
            if (!on()) return null;
            return clearRecents(await ensureStore(), deviceId || deviceName());
        },
        /** Undo: puts removed entries back into this device's file. Null where this device keeps no library. */
        async restoreRecents(entries) {
            if (!on()) return null;
            return restoreRecents(await ensureStore(), deviceId || deviceName(), entries);
        },
        /** The opens of every device merged (idle device files are only listed, never removed): [{ path, sha256, openedAt, device }]. */
        async readRecents(limit) {
            if (!on()) return null;
            return (await readAllRecents(await ensureStore(), limit ? { limit } : undefined)).entries;
        },
        /** Every `_library/setlists` record that can be read: [{ id, name, createdAt, updatedAt, entries: [{ id, path, sha256 }] }]. Null where this device keeps no library. */
        async readSetlists() {
            if (!on()) return null;
            const st = await ensureStore();
            const { records } = await listRecords(st, 'setlist');
            const index = tombstoneIndex((await readTombstones(st)).docs);   // a setlist with a tombstone newer than the setlist itself is deleted: out-of-date copies stay hidden
            return records.filter((r) => r.problems.every((p) => p === 'newer-version'))
                .filter((r) => !removedElsewhere({ path: setlistTombstonePath(r.doc.id), itemTime: r.doc.createdAt ?? 0, index }))
                .map((r) => r.doc);
        },
        /** Changes one setlist record (created when it is not there) with a per-entry merge on a conflict; `change(doc)` edits or returns the document. Null where this device keeps no library. */
        async saveSetlist(id, change) {
            if (!on()) return null;
            const st = await ensureStore();
            if (removedElsewhere({ path: setlistTombstonePath(id), itemTime: 0, index: tombstoneIndex((await readTombstones(st)).docs) })) return null;   // deleted: an out-of-date caller does not bring it back
            return (await saveSetlist(st, id, change)).doc;
        },
        /** Deletes one setlist record and writes its tombstone first (a failed tombstone throws and deletes nothing), so a device with an old copy cannot bring it back. Null where this device keeps no library. */
        async deleteSetlist(id) {
            if (!on()) return null;
            await recordDeletion(await ensureStore(), setlistTombstonePath(id));
            await deleteRecord(await ensureStore(), 'setlist', setlistFileStem(id));
            return true;
        },
        /** Every `_library/pins` record: { artists: [name], composers, pieces, unreadable, problems }. Null where this device keeps no library. */
        async readPins() {
            if (!on()) return null;
            return readPins(await ensureStore());
        },
        /** Pins (`pinned: true`) or unpins an artist by name in `_library/pins` (synced with the library, one file per pin). Null where this device keeps no library. */
        async pinArtist(name, pinned) {
            if (!on()) return null;
            const spec = { kind: 'artist', name };
            if (pinned) await pinRecord(await ensureStore(), spec); else await unpinRecord(await ensureStore(), spec);
            return true;
        },
        /** Pins or unpins a Classical tab composer ({ kind: 'composer', name }) or piece ({ kind: 'piece', composer, name: title }) in `_library/pins`. Null where this device keeps no library. */
        async pinKind(spec, pinned) {
            if (!on()) return null;
            if (!['composer', 'piece'].includes(spec?.kind)) return null;
            if (pinned) await pinRecord(await ensureStore(), spec); else await unpinRecord(await ensureStore(), spec);
            return true;
        },
        /** The library's own store and a small key-value table of the cache database (this device only, in no backup and no sync). Null where this device keeps no library. */
        async storeContext() {
            if (!on()) return null;
            const st = await ensureStore();
            // a write here may reset a sync baseline: the cloud-only cache is read again
            return { store: st, kv: { get: (k) => cache.getKv(k), put: (k, v) => { cloud = null; return cache.putKv(k, v); }, delete: (k) => { cloud = null; return cache.deleteKv(k); } } };
        },
        // ---- backup and restore of the tree (wiring step 6, storage/treeBackup.js); null where this device keeps no library ----
        /** Every file a backup carries (the song tree and `_library/`, this device's recents only): { device, files: [{ path, size, sha256, data }], skipped: [{ path, reason }] }. `keep(path, bytes)` may move the bytes to disk. Reads only. */
        async backupTree({ keep, onProgress = () => {}, shouldStop = () => false } = {}) {
            if (!on()) return null;
            const device = deviceId || deviceName();
            await ensureStore();
            // A backup is always complete (decided 2026-11-28): files kept in the cloud only are read from the cloud into the backup (nothing is
            // kept on the device), shown as the backup's 'cloud' phase. Offline, a failed read or Cancel stops the whole backup: no partial backup.
            const inCloud = new Set();
            for (const path of (await cloudFiles()).keys()) if (!(await raw.stat(path))) inCloud.add(path);
            let place = null;
            if (inCloud.size) {
                try { place = await openLocation(); } catch { place = null; }
                if (!place?.remote || place.location !== cloud.location) throw new CloudOnlyError('Part of your library is kept in the cloud. Connect to the internet to finish the backup.', { offline: true });
            }
            let failure = null, done = 0;
            const source = {
                list: (prefix) => store.list(prefix),
                read: async (path) => {
                    if (!inCloud.has(path)) return raw.read(path);
                    if (!failure && shouldStop()) failure = Object.assign(new Error('The backup was cancelled. Nothing was saved.'), { cancelled: true });
                    if (failure) throw failure;
                    onProgress({ phase: 'cloud', current: ++done, total: inCloud.size, name: path.slice(path.lastIndexOf('/') + 1) });
                    try { return await place.remote.read(path); } catch { failure = new CloudOnlyError('Part of your library could not be downloaded. Connect to the internet to finish the backup.', { path, offline: true }); throw failure; }
                },
            };
            const out = await collectTree(source, { device, keep, onProgress });
            if (failure) throw failure;   // collectTree notes a failed file as skipped; a backup missing a cloud file is not written at all
            return { device, ...out };
        },
        /** Restores backup entries ([{ path, size, sha256 }], `read(entry)` gives the bytes) into this library's own store: create-only, verified, nothing replaced. Reads the tree again after a write. Null where this device keeps no library. */
        async restoreTree(entries, read, opts = {}) {
            if (!on()) return null;
            const out = await restoreTreeFiles(await ensureStore(), entries, read, opts);
            if (!opts.dryRun && out.counts.added) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        // ---- sync of the tree with a remote store (wiring step 6, storage/treeSync.js); null where this device keeps no library ----
        /**
         * One sync of the whole tree with `remote` (any store that follows the contract). The baseline of that location lives on this device only, in the cache database
         * (never synced, in no backup). Resolves { status: 'done' | 'paused' | 'needs-confirm', plan, gate, report, baseline }: a paused auto sync and a manual sync that needs
         * a confirmation apply nothing and save nothing. A finished run is added to the device-local history (the last 20) and the tree is read again when this device changed.
         */
        async syncTree(remote, { location, auto = false, confirmed = false, history = safeStorage(), onProgress, shouldStop } = {}) {
            if (!on() || !remote || !location) return null;
            await ensureStore();
            const key = treeBaselineKey(location);
            const baseline = (await cache.getKv(key)) || emptyBaseline();
            // search providers and SoundFonts: this device's into the tree first (folderLibraryDeviceSync.js)
            const ds = await deviceSyncOf();
            if (ds) { try { await ds.mod.beforeTreeSync({ raw, view: store, remote, deps: ds.deps }); cloud = null; } catch (err) { console.warn('[sync] settings and SoundFonts were not prepared', err); } }
            // online-only: the device's own bytes are synced (never the view), and what it does not keep stays in the cloud
            const onlineOnly = onlineOnlyOn() ? await currentKeepRule({ downloaded: true }) : null;
            // saved while the run goes on; the location becomes the current one only when there was none, so a first sync that is cut off still shows its cloud-only files
            const onCheckpoint = async (partial) => {
                await cache.putKv(key, partial);
                if (!(await cache.getKv(CURRENT_LOCATION_KEY))) await cache.putKv(CURRENT_LOCATION_KEY, location);
            };
            const out = await runTreeSync({ onCheckpoint, local: raw, remote, baseline, auto, confirmed, songRoots: roots.map((r) => r.path), target: remote.label || '', onProgress, shouldStop, onlineOnly });
            if (out.status !== 'done') return out;
            await cache.putKv(key, out.baseline);
            await cache.putKv(CURRENT_LOCATION_KEY, location);
            cloud = null;
            await readCloudDetails(remote, out, onProgress, shouldStop);
            if (history && out.report.entries.length) recordReport(history, out.report);
            if (out.plan.items.some((i) => i.direction !== 'toCloud' && i.action !== 'forget' && i.action !== 'note')) { onProgress?.({ phase: 'library' }); if (started) await started.catch(() => {}); await this.refresh(); }
            // online-only: descriptions or setlists that came down can make more songs kept (pinned, in a setlist); their recordings follow now,
            // not at the next sync, so a downloaded pinned song is complete at once
            if (onlineOnly && !out.stopped && out.plan.items.some((i) => i.direction === 'toDevice' && /(^|\/)song\.json$|^_library\/setlists\//.test(i.path))) {
                const again = await currentKeepRule({ downloaded: true });
                const more = await runTreeSync({ onCheckpoint, local: raw, remote, baseline: out.baseline, confirmed: true, songRoots: roots.map((r) => r.path), target: remote.label || '', onProgress, shouldStop, onlineOnly: again });
                if (more.status === 'done') {
                    await cache.putKv(key, more.baseline);
                    cloud = null;
                    await readCloudDetails(remote, more, onProgress, shouldStop);
                    if (history && more.report.entries.length) recordReport(history, more.report);
                    if (more.plan.items.some((i) => i.direction !== 'toCloud' && i.action !== 'forget' && i.action !== 'note')) { onProgress?.({ phase: 'library' }); await this.refresh(); }
                    out.report.entries.push(...more.report.entries);
                    out.report.counts = countTreeEntries(out.report.entries);   // the caller's counts cover both passes
                }
            }
            // search providers and SoundFonts from the tree into this device's stores
            if (ds && !out.stopped) { try { onProgress?.({ phase: 'settings' }); await ds.mod.afterTreeSync({ raw, deps: ds.deps }); } catch (err) { console.warn('[sync] settings and SoundFonts were not applied', err); } }
            // A device that converted the earlier library leaves the marker after its first complete sync here (conversionMarker.js)
            if (!out.stopped) {
                try {
                    await markAfterTreeSync({ kv: { get: (k) => cache.getKv(k), put: (k, v) => cache.putKv(k, v) }, remote, location, report: out.report, songs: this.listSongs().length, device: deviceLabel() });   // shown on other devices: words, not the internal id
                } catch (err) { console.warn('[sync] the conversion marker could not be written; the next sync tries again', err); }
            }
            return out;
        },
        /**
         * "Remove local copies" (online-only): removes the bytes here of files this device does not keep and the cloud holds at the same version as at
         * the last sync with `location`; never pinned songs or songs in setlists. Resolves { removed: [path], freed, failed } or null where this device keeps no library.
         */
        async evictTree(remote, { location } = {}) {
            if (!on() || !remote || !location) return null;
            await ensureStore();
            const key = treeBaselineKey(location);
            const baseline = (await cache.getKv(key)) || emptyBaseline();
            const items = planEviction({ local: await raw.list(''), remote: await remote.list(''), baseline, onlineOnly: await currentKeepRule() });
            // a pack's summary is kept (read from its bytes now when there is none) before the bytes go, so the list still shows its song
            const base = basePackReader();
            for (const it of items.filter((x) => isPackPath(x.path))) {
                const c = await cache.getKv(PACK_SUMMARY(it.path));
                const r = baseline.files[it.path].r;
                if (c && c.l === it.version) { if (c.r !== r) await rememberPackSummary(it.path, { ...c, r }); continue; }
                try { await rememberPackSummary(it.path, { l: it.version, r, summary: await base(raw, { path: it.path, size: it.size, version: it.version }) }); } catch { items.splice(items.indexOf(it), 1); }   // unreadable: kept here
            }
            // a score's or book PDF's hash likewise (from reconcile's own table when it has it)
            for (const it of items.filter((x) => isHashedPath(x.path))) {
                const c = await cache.getKv(SCORE_HASH(it.path));
                const r = baseline.files[it.path].r;
                if (c && c.l === it.version) { if (c.r !== r) await cache.putKv(SCORE_HASH(it.path), { ...c, r }); continue; }
                const known = state?.hashes?.[`${it.path}\u0000${it.size}\u0000${it.version}`];
                try { await cache.putKv(SCORE_HASH(it.path), { l: it.version, r, sha256: known || await hashBytesOf(it.path, { path: it.path, size: it.size, version: it.version }, raw) }); } catch { items.splice(items.indexOf(it), 1); }
            }
            const out = await applyEviction(raw, baseline, items);
            await cache.putKv(key, out.baseline);
            await cache.putKv(CURRENT_LOCATION_KEY, location);
            cloud = null;
            if (out.removed.length) { if (started) await started.catch(() => {}); await this.refresh(); }
            return { removed: out.removed, freed: out.freed, failed: out.failed };
        },
        /** What "Remove local copies" would free, from the last sync's baseline (no cloud is read): { files, bytes }. */
        async estimateEviction() {
            if (!on()) return null;
            await ensureStore();
            const location = await cache.getKv(CURRENT_LOCATION_KEY);
            if (!location) return { files: 0, bytes: 0 };
            const baseline = (await cache.getKv(treeBaselineKey(location))) || emptyBaseline();
            const remote = Object.entries(baseline.files || {}).filter(([, b]) => b?.r != null).map(([path, b]) => ({ path, version: b.r }));
            const items = planEviction({ local: await raw.list(''), remote, baseline, onlineOnly: await currentKeepRule() });
            return { files: items.length, bytes: items.reduce((n, i) => n + i.size, 0) };
        },
        /**
         * Where a song's files are, for its row in the library, from the last read of the tree (reads nothing): { here, inCloud, total } over the files that
         * can stay in the cloud (canBeCloudOnly), or null where this device keeps no library, does not sync, or the folder is unknown.
         */
        filesStateNow(path) {
            if (!on() || !cloud?.location) return null;
            if (rootIndex.of !== roots) rootIndex = { of: roots, map: new Map(roots.map((r) => [r.path, r])) };
            const root = rootIndex.map.get(path);
            if (!root) return null;
            const files = (root.files || []).filter((f) => canBeCloudOnly(f.path));
            const inCloud = files.filter((f) => isCloudOnlyVersion(f.version)).length;
            return { here: files.length - inCloud, inCloud, total: files.length };
        },
        /**
         * Where the files of one folder (a song or an album) are, for its menu: { here, inCloud, total, cloud } where `here` counts the files on this device
         * that can stay in the cloud (recordings, scores, packs, book PDFs; not song.json or mappings), `inCloud` the ones kept in the cloud only, and `cloud`
         * whether this device syncs with a location. `first`: one entry directly inside the folder (to show it in the file manager). Null when off.
         */
        async folderFiles(prefix) {
            if (!on()) return null;
            await ensureStore();
            const under = `${String(prefix).replace(/\/+$/, '')}/`;
            const local = (await raw.list(under)).filter((e) => e.path.startsWith(under));
            const files = await cloudFiles();
            const inCloud = [...files.keys()].filter((p) => p.startsWith(under)).length;
            const here = local.filter((e) => canBeCloudOnly(e.path)).length;
            const first = local.length ? `${under}${local[0].path.slice(under.length).split('/')[0]}` : null;
            return { here, inCloud, total: here + inCloud, cloud: Boolean(cloud.location), first };
        },
        /**
         * Opening a song downloads all of it (decided 2026-11-30), so a song is either here whole or in the cloud: every file of the song folder kept in the
         * cloud only comes down, one at a time. `folderLibrary:songFetch` events ({ phase: 'start' | 'progress' | 'done' | 'error', path, current, total, message })
         * say so once for the song, not per file. Offline, nothing is tried and nothing is said (the next open tries again). Resolves { files, failed } or null.
         */
        async downloadSong(path) {
            if (!on()) return null;
            await ensureStore();
            const under = `${path}/`;
            const todo = [...(await cloudFiles()).keys()].filter((p) => p.startsWith(under));
            if (!todo.length) return { files: 0, failed: 0 };
            let place = null;
            try { place = await openLocation(); } catch { place = null; }
            if (!place?.remote) return { files: 0, failed: 0, offline: true };
            const tell = (phase, extra = {}) => { try { globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:songFetch', { detail: { phase, path, total: todo.length, ...extra } })); } catch { /* no events here (tests) */ } };
            tell('start', { current: 0 });
            let done = 0, failed = 0, message = '';
            for (const p of todo) {
                try { await fetchOne(p, { quiet: true }); done++; } catch (err) { failed++; message = err?.message || message; }
                tell('progress', { current: done + failed });
            }
            if (done) { if (started) await started.catch(() => {}); await this.refresh(); }
            tell(failed ? 'error' : 'done', { current: done, message });
            return { files: done, failed };
        },
        /** Is this file kept in the cloud only (opening it downloads it)? */
        async isCloudOnly(path) { if (!on()) return false; await ensureStore(); return (await cloudFiles()).has(path); },
        /** What the store holds, for Settings and the backup card: { entries: [{ path, size }], counts, usage }. One listing, no file is read. Null where this device keeps no library or before the store is open. */
        async stats() {
            if (!on() || !store) return null;
            const entries = (await raw.list('')).map((e) => ({ path: e.path, size: e.size }));   // what is on this device (not the cloud-only files)
            return { entries, counts: libraryCounts(entries, [...views.values()]), usage: libraryUsage(entries) };
        },
        // ---- export (wiring step 6, storage/folderExport.js); null where this device keeps no library or for an unknown song. Nothing is written to the library. ----
        /** "Export as .mpak" for one path song: { blob, filename, manifest, warnings, counts } (a spec-valid single pack built from the merged view). Throws when the song has no readable score. */
        async exportMpak(path) {
            const view = on() && store ? views.get(path) : null;
            return view ? exportSongAsMpak(store, view) : null;
        },
        /** Bulk export of every song as a pack, each handed to `sink({ name, blob, path })` as it is made (see exportTreeAsMpaks); `mode: 'files'` hands over the tree's files as they are instead. */
        async exportAll({ sink, onProgress, mode = 'mpak' } = {}) {
            if (!on() || !store) return null;
            return mode === 'files' ? exportTreeFiles(store, { sink, onProgress }) : exportTreeAsMpaks(store, this.listSongs(), { sink, onProgress });
        },
        // ---- housekeeping (wiring step 5): Manage files and Needs attention; every call is null where this device keeps no library or before the first refresh ----
        /** What reconcile and the merge last computed, for the housekeeping functions: { reconciled: { roots, unfiled, issues, state }, views }. */
        snapshot() { return on() && store && lastState ? { reconciled: { roots, unfiled, issues, state: lastState }, views } : null; },
        /** Manage files for one song: unmapped audio and other files, missing entries with relink candidates, the Unfiled files beside it. Reads only. */
        manage(path, opts) { const snap = this.snapshot(); return snap ? housekeeping.manageData(snap, path, opts) : null; },
        /** The library's Needs attention list: upkeep rows, Unfiled files, collisions and flags. Reads the kept list from `_library/ignored/`. */
        async upkeep() {
            const snap = this.snapshot();
            if (!snap) return null;
            let ignored = [];
            try { ignored = (await readIgnored(store)).items; } catch { ignored = []; }
            return { ...housekeeping.upkeepData(snap, { attention: this.needsAttention(), ignored }), ignored };
        },
        /** One housekeeping write for a path song or the tree (see folderLibraryHousekeeping.js), then the tree is read again. Null where this device keeps no library. */
        async housekeep(op, path, req = {}) {
            const snap = this.snapshot();
            if (!snap) return null;
            const root = roots.find((r) => r.path === path), view = views.get(path);
            const ctx = { root, view };
            if (path !== null && path !== undefined && (!root || !view) && op !== 'moveUnfiled' && op !== 'delete' && op !== 'keepRow') return null;
            let out;
            switch (op) {
                case 'assign': out = await housekeeping.assignAudio(store, ctx, req, baseFor(path)); break;
                case 'ignore': out = await housekeeping.ignoreAudio(store, ctx, req, baseFor(path)); break;
                case 'stemSet': out = await housekeeping.assignStemSet(store, ctx, req); break;
                case 'groupStems': out = await housekeeping.groupLooseStems(store, snap, ctx, req, { ...baseFor(path), moveCloudOnly }); break;
                case 'relink': out = await housekeeping.relinkEntry(store, snap, ctx, req, baseFor(path)); break;
                case 'moveUnfiled': out = await housekeeping.moveUnfiled(store, snap, req); break;
                case 'keepRow': out = await housekeeping.keepRow(store, req.row, req.action, baseFor(req.action?.ignore?.folder)); break;
                case 'removeRecording': out = await housekeeping.removeRecording(store, snap, ctx, req, baseFor(path)); break;
                case 'removeAudio': out = await housekeeping.removeAudio(store, snap, ctx, req, baseFor(path)); break;
                case 'moveVideo': out = await housekeeping.moveVideo(store, ctx, req, baseFor(path)); break;
                case 'removeVideo': out = await housekeeping.removeVideo(store, snap, ctx, req, baseFor(path)); break;
                case 'removeMissing': out = await housekeeping.removeMissing(store, ctx, req, baseFor(path)); break;
                case 'removeScores': out = await housekeeping.removeScores(store, snap, ctx, req, baseFor(path)); break;
                case 'removeUnmapped': out = await housekeeping.removeUnmapped(store, snap, ctx, req); break;
                case 'removePacks': out = await housekeeping.removePacks(store, snap, ctx, req); break;
                case 'delete': {
                    let ignored = [];
                    try { ignored = (await readIgnored(store)).items; } catch { ignored = []; }
                    out = await housekeeping.deleteOffered(store, snap, housekeeping.upkeepData(snap, { attention: [], ignored }).rows, req);
                    break;
                }
                default: return null;
            }
            if (out.ok || out.partial || out.deleted?.length) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        // ---- renames, moves and deletes of path songs (confirmed writer, storage/pathMove.js); each call is null where this device keeps no library or before the first refresh ----
        /**
         * What moving the folder `from` (a song, an album or an artist) to `to` would do: the files and where they go, what is in the way, what is refused. Writes nothing.
         * See planFolderMove. `to` is adjusted to the spelling of folders that already exist.
         */
        async planMove(from, to, { books = false } = {}) {   // books: true moves a book folder, or an album with its books
            if (!on() || !store || !lastState) return null;
            return planFolderMove({ files: await store.list(`${from}/`), known: Object.keys(lastState.table || {}), roots, from, to, books });
        },
        /**
         * Applies a plan from planMove, only with `confirmed: true`: the files are moved (each copy verified before its source goes; a failed run puts back what it moved), then the
         * references follow (setlist entries, this device's recents, kept files, an artist's pin, a tombstone for each old song path), then the tree is read again. A reference that could
         * not be updated is a warning and never undoes the move. Resolves { ok, ...run, updated, warnings, from, to, songs } .
         */
        async applyMove(plan, { confirmed = false } = {}) {
            if (!on() || !store || !lastState) return null;
            const run = await runFolderMove(store, plan, { confirmed });
            if (!run.ok) { if (run.moved?.length) { if (started) await started.catch(() => {}); await this.refresh(); } return { ...run, from: plan?.from, to: plan?.to }; }
            const followed = await followMove(store, { from: plan.from, to: plan.to, songs: plan.songs, deviceId: deviceId || deviceName() });
            if (started) await started.catch(() => {});
            await this.refresh();
            return { ...run, ...followed, from: plan.from, to: plan.to, songs: plan.songs, changes: run.moved.map((path, i) => ({ path: plan.files[i].from, to: path, change: 'moved' })) };
        },
        /** What combining the song `from` into the song `to` would do (storage/songCombine.js). Writes nothing. Null unless both are plain songs (no book, slice or song inside). */
        async planCombine(from, to) {
            if (!on() || !store || !lastState) return null;
            const plain = (path) => {
                const root = roots.find((r) => foldName(r.path) === foldName(path));
                return root?.kind === 'song' && !root.parentBook && !roots.some((r) => r !== root && isInside(r.path, root.path)) ? root.path : null;
            };
            const a = plain(from), b = plain(to);
            return a && b && a !== b ? planSongCombine(store, { from: a, to: b }) : null;
        },
        /** Applies a plan from planCombine, only with `confirmed: true`; the references to `from` then follow as for a move, and the tree is read again. */
        async applyCombine(plan, { confirmed = false, typed } = {}) {
            if (!on() || !store || !lastState) return null;
            const run = await runSongCombine(store, plan, { confirmed, typed });
            const followed = run.ok ? await followMove(store, { from: plan.from, to: plan.to, songs: [plan.from], deviceId: deviceId || deviceName() }) : {};
            if (started) await started.catch(() => {});
            await this.refresh();
            return { ...run, ...followed, from: plan.from, to: plan.to };
        },
        /**
         * The metadata enrichment move (Unknown Album gets the real album): plans the move of a song to `to` and, when the plan has no problem, applies it without asking (decided 2026-11-24).
         * A plan with a problem (a name already taken, a book) changes nothing and is returned for Needs attention. Resolves the applyMove result or { ok: false, reason: 'plan', problems }.
         */
        async enrichMove(path, to) {
            const plan = await this.planMove(path, to);
            if (!plan) return null;
            if (!plan.ok) return { ok: false, reason: 'plan', problems: plan.problems, from: path, to: plan.to };
            return this.applyMove(plan, { confirmed: true });
        },
        /** What deleting the song folder `path` and everything in it would remove (see planFolderDelete). Writes nothing. */
        async planDelete(path, { book = false } = {}) {   // book: true plans removing a book folder with its slices (the plan lists them)
            if (!on() || !store || !lastState) return null;
            return planFolderDelete({ files: await store.list(`${path}/`), roots, path, book });
        },
        /** Adds a book (its PDF and book.json) under its album's Books folder; see storage/bookFolderAdd.js. The tree is read again. Null where this device keeps no library. */
        async addBook(req) {
            if (!on()) return null;
            if (!lastState) await this.refresh();
            const out = await addBookToFolder(await ensureStore(), { ...req, known: [...views.keys()], books: roots.filter((r) => r.kind === 'book').map((r) => r.path) });
            if (out.ok && out.created) await this.refresh();
            return out;
        },
        /** Adds slices (page ranges of the book's PDF) as song folders inside a book. Null where this device keeps no library or for an unknown book. */
        async addSlices(bookPath, pdfSha, entries) {
            if (!on() || !views.has(bookPath) || views.get(bookPath).kind !== 'book') return null;
            const out = await addSlicesToBook(await ensureStore(), bookPath, pdfSha, entries);
            if (out.added.length) await this.refresh();
            return out;
        },
        /** Sets an album song's page range of its album's book (in the song's own song.json). Null where this device keeps no library or for an unknown song. */
        async setBookPages(songPath, pdfSha, range) {
            if (!on() || !views.has(songPath)) return null;
            const out = await setSongBookPages(await ensureStore(), songPath, pdfSha, range);
            if (out.ok) await this.refresh();
            return out;
        },
        /** Applies a plan from planDelete only with `confirmed: true`: a tombstone first, then every file with the version the plan saw (song.json last), then the tree is read again. */
        async applyDelete(plan, { confirmed = false } = {}) {
            if (!on() || !store || !lastState) return null;
            const out = await runFolderDelete(store, plan, { confirmed });
            if (out.ok || out.deleted?.length) { if (started) await started.catch(() => {}); await this.refresh(); }
            return { ...out, song: plan?.path };
        },
        /** "Delete all tabs" (mode 'tabs') or deleting several song and book folders (mode 'all'); see storage/bulkRemove.js. Writes nothing. */
        async planBulkRemove(req) {
            if (!on() || !store || !lastState) return null;
            return planBulkRemove(store, { roots, views }, req);
        },
        /** Applies a plan from planBulkRemove, only with `confirmed: true`, then reads the tree again once. */
        async applyBulkRemove(plan, { confirmed = false } = {}) {
            if (!on() || !store || !lastState) return null;
            const out = await runBulkRemove(store, { roots, views }, plan, { confirmed });
            if (confirmed) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /** Collisions, flags and Unfiled files, each { kind, ... }. */
        needsAttention() {
            if (!on()) return EMPTY;
            const out = [];
            for (const i of issues) out.push({ kind: 'issue', ...i });
            for (const r of roots) {
                if (r.kind === 'both-markers' && !r.flags.length) out.push({ kind: 'flag', path: r.path, code: 'both-markers' });
                for (const f of r.flags) if (f.code !== 'case-twin') out.push({ kind: 'flag', path: r.path, ...f });
                if (r.hidden) out.push({ kind: 'hidden', path: r.path });
            }
            for (const u of unfiled) out.push({ kind: 'unfiled', ...u });
            return out;
        },
        /**
         * Delete all data: removes the library's own store and its cache database from this browser (the two databases only; never `majestictab_db`), after closing them.
         * The caller has already had the person's confirmation. Where this device keeps no library it does nothing at all and answers null. Resolves { deleted: [database names] }.
         */
        async eraseAll() {
            if (!on()) return null;
            store?.close(); cache?.close(); store = null; cache = null; started = null;
            views = new Map(); roots = []; issues = []; unfiled = []; lastState = null; state = null; keptInputs = null; storedInputPaths = null;
            viewCache.clear(); versions.clear(); opened.clear();
            const idb = factory || globalThis.indexedDB;
            const names = [INDEXED_DB_STORE_NAME, cacheName || FOLDER_LIBRARY_CACHE_DB];
            for (const name of names) {
                await new Promise((resolve, reject) => {
                    const req = idb.deleteDatabase(name);
                    const timer = setTimeout(() => reject(new Error('The library is open in another tab. Close it and try again.')), 8000);
                    req.onsuccess = () => { clearTimeout(timer); resolve(); };
                    req.onerror = () => { clearTimeout(timer); reject(req.error); };
                });
            }
            return { deleted: names };
        },
        close() { store?.close(); cache?.close(); store = null; cache = null; },
    };
}

/** Developer hook: `window.majesticFolderLibrary` is the library, for looking at the result in the console. */
export function installFolderLibraryHook(target = globalThis, deps = {}) {
    if (!isFolderLibraryEnabled()) return null;
    // where the library lives on this device (libraryLocation.js): the app's folder, or IndexedDB in a browser and until a library there is moved
    const createStore = deps.createStore || (async () => (await import('./libraryLocation.js')).libraryStoreForThisDevice({
        indexedDB: deps.indexedDB || globalThis.indexedDB, IDBKeyRange: deps.IDBKeyRange || globalThis.IDBKeyRange,
    }));
    const lib = createFolderLibrary({ ...deps, createStore });
    target.majesticFolderLibrary = lib;
    return lib;
}
