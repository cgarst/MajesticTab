// folderLibrary.js
// The one entry point to the folder-tree library (plan: song-folder-library-plan.md): the library wherever this device keeps one
// (libraryHere.js: the app always, never a browser). Where there is none (a browser) every call returns an empty result at once and touches nothing, and importing this file has no side effect.
//
// It: opens the library's own IndexedDB store (storage/indexedDbStore.js, database `majestictab_library_files`, never
// `majestictab_db`), runs reconcile over it, builds a merged view per song and book with the pack reader, and keeps the reconcile
// cache in a second own database (`majestictab_library_cache`): one row per file (path, size, version, modifiedTime) plus the feed
// token, the per-song fingerprints and the hashes of loose scores. The cache is only a cache: it is never synced, and losing it costs
// one full listing. The tree is read only except `writeMapping` and `setSelected` (wiring step 3: a path song's mappings and chosen recordings, to this library's own store only).
import { readSongRig, SONG_RIG_FILE } from './rig/rigFile.js';
import { readBookJson, updateBookJson, putBookIndex, unindexedPdfs } from './storage/bookJson.js';
import { sha256 } from './mpak/core/index.js';
import { startBackgroundTask } from './utils/backgroundTask.js';
import { libraryCounts, libraryUsage } from './folderLibraryUsage.js';
import { libraryHere } from './libraryHere.js';
import { createIndexedDbStore, INDEXED_DB_STORE_NAME } from './storage/indexedDbStore.js';
import { addToSongFolder, songFolderFor } from './storage/songFolderAdd.js';
import { addBookToFolder, addSlicesToBook, setSongBookPages } from './storage/bookFolderAdd.js';
import { MOVED_HASHES_KEY } from './storage/songFolderReconcile.js';
import { loadSongView, bookPrintOf, isTextTabRel, isTextTabId } from './storage/songFolderMerge.js';
import { ConflictError, readText, writeText } from './storage/contract.js';
import { storeSource } from './storage/packStore.js';
import { writeMappingFile, writeSelected, writeAudio, writeStemGroup, writePinned, writeDefaultTab, writeSongFacts, writeSongMusicBrainz, writeTabTuning, writeTabDetails, fillTabDetails, writeSynthMidi } from './folderLibraryWrite.js';
import { readSongJson, updateSongJson, putSongIndex } from './storage/songJson.js';
import { slimSummary, readViewSyncs, applySyncs, viewWithSyncs } from './storage/packSyncs.js';
import * as housekeeping from './folderLibraryHousekeeping.js';
import { planFolderMove, planFolderDelete, runFolderMove, runFolderDelete, isInside } from './storage/pathMove.js';
import { planBulkRemove, runBulkRemove } from './storage/bulkRemove.js';
import { replaceScoreFile } from './storage/songFolderReplace.js';
import { followMove } from './folderLibraryMove.js';
import { foldName } from './storage/layoutNames.js';
import { planSongCombine, runSongCombine } from './storage/songCombine.js';
import { planFolderMerge, runFolderMerge } from './storage/folderMerge.js';
import { collectTree, restoreTree as restoreTreeFiles } from './storage/treeBackup.js';
import { exportSongAsMpak, exportTreeAsMpaks } from './storage/folderExport.js';
import { readIgnored, RECENTS_LIMIT, listRecords, saveSetlist, setlistFileStem, deleteRecord, pin as pinRecord, unpin as unpinRecord, readPins } from './storage/libraryRecords.js';
import { seedBrowserCache } from './webSeed.js';
import { nativePlaceOf, nativeRead as defaultNativeRead, NATIVE_INPUTS_FORMAT } from './libraryReadNative.js';

export const FOLDER_LIBRARY_CACHE_DB = 'majestictab_library_cache';
export const FOLDER_LIBRARY_DEVICE_KEY = 'majestictab_library_device_id';   // device-local id; in no backup or sync list
const RECENTS_KV_KEY = 'recents';
// what makes an update of a server library large enough for a background task
const LARGE_FILES = 50, LARGE_BYTES = 10e6;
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
        /** Clears the saved folder index (`files`, `inputs`, and index metadata in `kv`) while keeping other `kv` entries intact. */
        async clearIndex() {
            const d = await open();
            const tx = d.transaction([FILES, KV, INPUTS], 'readwrite');
            const files = tx.objectStore(FILES), inputs = tx.objectStore(INPUTS), kv = tx.objectStore(KV);
            const done = new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
            done.catch(() => {});
            const [fileRows, inputRows] = await Promise.all([request(files.getAll()), request(inputs.getAll())]);
            const puts = [
                ...fileRows.map((r) => request(files.delete(r.path))),
                ...inputRows.map((r) => request(inputs.delete(r.path))),
                ...['saved', 'token', 'songs', 'hashes'].map((k) => request(kv.delete(k))),
            ];
            await Promise.all(puts);
            await done;
        },
        close() { try { db?.close(); } catch { /* already closed */ } db = null; },
    };
}

const EMPTY = Object.freeze([]);
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Backfills `song.json` `index` (`scores` and `packs`) for any song folder in `roots` whose `song.json` is missing it or has a stale size.
 * Safe to run after a desktop library read: uses `updateSongJson` (`ifVersion` + `mergeSongJson`) and skips unreadable or newer-version `song.json`s.
 */
export async function backfillSongJsonIndex(store, roots, inputsByPath, { concurrency = 6 } = {}) {
    if (!store || !Array.isArray(roots) || !inputsByPath) return 0;
    const tasks = [];
    for (const r of roots) {
        if (r.kind !== 'song' || r.hidden) continue;
        const inputs = inputsByPath.get(r.path)?.inputs;
        const sj = inputs?.songJson;
        if (sj && (!sj.doc || sj.readOnly)) continue;
        const sizeByRel = new Map((r.files || []).map((f) => [f.rel, f.size]));
        const idxScores = sj?.doc?.index?.scores;
        const idxPacks = sj?.doc?.index?.packSummaries;
        const legacy = sj?.doc?.index?.packs !== undefined;   // the earlier index with every sync point in it: rewritten without
        const scores = [];
        for (const [rel, sha256] of Object.entries(r.scoreHashes || {})) {
            const size = sizeByRel.get(rel);
            if (typeof size !== 'number' || !SHA256_RE.test(sha256)) continue;
            const prev = idxScores?.[rel];
            if (prev?.size === size && prev?.sha256 === sha256) continue;
            scores.push({ file: rel, size, sha256 });
        }
        const packs = [];
        for (const p of inputs?.packs || []) {
            if (!p?.summary || typeof p.summary !== 'object') continue;
            const size = sizeByRel.get(p.rel);
            if (typeof size !== 'number') continue;
            const prev = idxPacks?.[p.rel];
            if (prev?.size === size && prev?.summary) continue;
            packs.push({ file: p.rel, size, summary: slimSummary(p.summary) });
        }
        if (scores.length || packs.length || legacy) tasks.push({ path: r.path, baseline: sj || null, scores, packs });
    }
    if (!tasks.length) return 0;
    let at = 0, updated = 0;
    const worker = async () => {
        while (at < tasks.length) {
            const t = tasks[at++];
            try {
                const res = await updateSongJson(store, t.path, (doc) => putSongIndex(doc, { scores: t.scores, packs: t.packs }), { baseline: t.baseline });
                if (!res?.unchanged) updated++;
            } catch { /* another writer or read-only folder; leave for next read */ }
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
    return updated;
}

/**
 * Migration task: records the fingerprint of each book PDF that book.json lacks it for, so that a device reading the
 * library from a server need not download the book to work it out. Desktop folders only: it reads the whole PDF.
 */
export async function backfillBookIndex(store, roots) {
    let updated = 0;
    for (const r of roots || []) {
        if (r.kind !== 'book' || r.hidden) continue;
        const pdfs = (r.files || []).filter((f) => /^[^/]+\.pdf$/i.test(f.rel));
        try {
            const stored = pdfs.length ? await readBookJson(store, r.path) : null;
            if (!stored?.doc || stored.readOnly) continue;
            const entries = [];
            for (const p of unindexedPdfs(stored.doc, pdfs)) entries.push({ rel: p.rel, size: p.size, sha256: await sha256(await store.read(`${r.path}/${p.rel}`)) });
            if (!entries.length) continue;
            await updateBookJson(store, r.path, (doc) => putBookIndex(doc, entries));
            updated++;
        } catch { /* another writer or an unreadable file; the next read tries again */ }
    }
    return updated;
}

/**
 * Migration task: marks existing auto-mapped sync files (`sync/*.json` and `<Tab>/sync/*.json`) that have no
 * `autoMapVersion` as version 1. Leaves `.mpak` files untouched.
 */
export async function backfillAutoMapVersion(store, roots, inputsByPath, { concurrency = 6, failedPaths = null } = {}) {
    if (!store || !Array.isArray(roots) || !inputsByPath) return 0;
    const tasks = [];
    for (const r of roots) {
        if ((r.kind !== 'song' && r.kind !== 'book') || r.hidden) continue;
        const inputs = inputsByPath.get(r.path)?.inputs;
        if (!inputs) continue;
        for (const map of [inputs.syncData, inputs.tabSyncData]) {
            if (!map || typeof map !== 'object') continue;
            for (const [rel, data] of Object.entries(map)) {
                if (!data || data.error || typeof data !== 'object') continue;
                if (Number.isInteger(data.autoMapVersion) && data.autoMapVersion >= 1) continue;
                if (!Array.isArray(data.points) || !data.points.some((p) => p?.source === 'auto')) continue;
                const filePath = `${r.path}/${rel}`;
                if (failedPaths?.has(filePath)) continue;
                tasks.push({ filePath, data });
            }
        }
    }
    if (!tasks.length) return 0;
    let at = 0, updated = 0;
    const worker = async () => {
        while (at < tasks.length) {
            const t = tasks[at++];
            try {
                const entry = await store.stat(t.filePath);
                if (!entry) continue;
                const cur = JSON.parse(await readText(store, t.filePath));
                if (!cur || typeof cur !== 'object' || Number.isInteger(cur.autoMapVersion)) continue;
                if (!Array.isArray(cur.points) || !cur.points.some((p) => p?.source === 'auto')) continue;
                await writeText(store, t.filePath, JSON.stringify({ ...cur, autoMapVersion: 1 }, null, 2) + '\n', { ifVersion: entry.version });
                t.data.autoMapVersion = 1;
                updated++;
            } catch (err) {
                if (!(err instanceof ConflictError)) failedPaths?.add(t.filePath);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
    return updated;
}

/**
 * @param deps.storage    flag storage (getItem); default localStorage
 * @param deps.indexedDB, deps.IDBKeyRange   injected factory for tests; default the globals
 * @param deps.readPack   pack reader for the merge; default the range-read reader
 * @param deps.createStore   tests only: returns the store to read (default the IndexedDB adapter)
 * @param deps.hashFile   async (path, entry) -> sha256; default reads the file from the store
 * @param deps.nativeRead  the native read (libraryReadNative.js nativeRead): default that one (it is null outside the app); null: never; tests pass a stand-in
 */
export function createFolderLibrary({ storage, indexedDB: factory, IDBKeyRange: range, cacheName, createStore, deviceId, nativeRead = defaultNativeRead } = {}) {
    let store = null, cache = null, state = null, started = null;
    let keptInputs = null, storedInputPaths = null;   // the native read's saved inputs per song folder (valid ones), and every path that has a row
    let views = new Map(), roots = [], issues = [], unfiled = [], lastState = null;
    const pendingPaths = new Set();
    const viewCache = new Map();
    const versions = new Map();   // mapping file path -> version this session last wrote or saw, for ifVersion
    const opened = new Map();   // song path -> { songJson: { doc, version } | null }: what the song's files were when it opened (the ifVersion base of every later write)
    const on = () => isFolderLibraryEnabled();
    let recentsLock = Promise.resolve();
    const withRecentsLock = (fn) => { const p = recentsLock.then(fn, fn); recentsLock = p.catch(() => {}); return p; };

    async function loadCachedRecents() {
        const cached = await cache.getKv(RECENTS_KV_KEY);
        return Array.isArray(cached) ? cached : null;
    }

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
                if (globalThis.window?.__MT_REMOTE__) state = await seedBrowserCache(globalThis.window.__MT_REMOTE__, cache, state);   // what the computer already has
                if (!state) { const moved = await cache.getKv(MOVED_HASHES_KEY); if (moved) state = { hashes: moved }; }   // just moved here: only the score hashes
                store = made;
                return store;
            })().finally(() => { opening = null; });
        }
        return opening;
    }

    // The first read of a library (a new install, or a folder this device has not read before) can take a while on a large one, so it says how far it is
    // (`folderLibrary:reading` events { phase: 'start' | 'progress' | 'done', scanPhase: 'listing' | 'hashing' | 'songs', listed, current, total }) and lists the
    // songs already read as it goes. A later read keeps the list it has until the new one is complete.
    let reading = null, savedRead = null;
    // a server library's pins are read from the device's copy, unless a pin was written since that copy was brought up to date
    let pinWrites = 0, copyHas = 0;
    // and so are its setlists, with those changed here since that copy laid over it: id -> { doc (null when deleted), n (the change's number) }
    const setlistEdits = new Map();
    let setlistWrites = 0, copySetlists = 0;
    const failedAutoMapPaths = new Set();
    const knownSyncs = new Map();   // hash -> the sync data of opened songs' packs (packSyncs.js), put back into a view rebuilt after a change
    const SONG_READS_AT_ONCE = 6;
    const sayReading = () => { try { globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:reading', { detail: { ...(reading || { scanPhase: 'listing', listed: 0, current: 0, total: 0 }), phase: reading ? 'progress' : 'done' } })); } catch { /* no events here (tests) */ } };
    const sayUpdating = (detail) => { try { globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:updating', { detail })); } catch { /* no events here (tests) */ } };
    const sayReadingPhase = (phase) => { try { globalThis.dispatchEvent?.(new CustomEvent('folderLibrary:reading', { detail: { ...(reading || { scanPhase: 'listing', listed: 0, current: 0, total: 0 }), phase } })); } catch { /* no events here (tests) */ } };

    async function refreshNow() {
        const firstRead = !lastState;
        if (firstRead) { reading = { scanPhase: 'listing', listed: 0, current: 0, total: 0 }; sayReadingPhase('start'); }
        try {
            await ensureStore();
            if (!firstRead && store.prepareRead) sayUpdating({ phase: 'checking' });
            await readTree(firstRead);
        } finally {
            if (!firstRead) sayUpdating({ phase: 'done' });
            if (firstRead) {
                sayReadingPhase('done'); reading = null;
            }
        }
    }

    /** Reads the library natively (libraryReadNative.js) and merges each song folder with `loadSongView`. */
    async function readTree(firstRead, saved = null) {
        // A server library is read by the page, so the page asks for the background task, and keeps it until the whole read is done:
        // a phone refuses a new one once the app is left
        const held = { task: null };
        try {
            await readTreeUnder(held, firstRead, saved);
        } catch (err) {
            held.task?.end('error');
            throw err;
        }
        held.task?.end('done');
    }

    async function readTreeUnder(held, firstRead, saved) {
        // a server library is first copied down as far as the reader needs it (storage/cloudMirror.js)
        // asked for before the server lists its files, which alone can take longer than the person stays
        if (!saved && firstRead && store?.prepareRead) held.task = startBackgroundTask({ kind: 'library', title: 'Getting your library' });
        // A later read asks only for a large update, so a few changed files do not post the system's progress display
        const fetching = (current, total, unit) => {
            const title = firstRead ? 'Getting your library' : 'Updating your library';
            const large = total > (unit === 'bytes' ? LARGE_BYTES : LARGE_FILES);
            if (firstRead || large) held.task ||= startBackgroundTask({ kind: 'library', title });
            held.task?.update({ title, percent: total ? Math.floor((current / total) * 100) : 0 });
            if (!firstRead) return sayUpdating({ phase: 'fetching', current, total, unit, large: Boolean(held.task) });
            Object.assign(reading, { scanPhase: 'fetching', current, total, unit }); sayReading();
        };
        let place;
        const written = pinWrites, setlistsWritten = setlistWrites;
        place = saved ? saved : store?.prepareRead ? await store.prepareRead({ onProgress: fetching }) : nativePlaceOf(store?.libraryPlace) || (nativeRead !== defaultNativeRead ? { kind: 'path', root: '', stubs: false } : null);
        if (!saved) { copyHas = written; copySetlists = setlistsWritten; }
        if (store?.prepareRead && firstRead) { Object.assign(reading, { scanPhase: 'listing', current: 0, total: 0 }); sayReading(); }
        if (!place || !nativeRead) throw new Error('Native library read is unavailable');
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
            if (m.type === 'listed' && firstRead) { reading.scanPhase = 'listing'; reading.listed = m.found || 0; sayReading(); }
            else if (m.type === 'hashed' && firstRead) { reading.scanPhase = 'hashing'; reading.current = m.done || 0; reading.total = m.total || 0; sayReading(); }
            else if (m.type === 'reconciled') {
                result = m.result;
                if (firstRead) { reading.scanPhase = 'songs'; reading.current = 0; reading.total = result.roots.filter((r) => !r.hidden && r.kind !== 'both-markers').length; sayReading(); }
            } else if (m.type === 'song') songs.set(m.path, m);
            else if (m.type === 'progress' && firstRead) { reading.scanPhase = 'songs'; reading.current = m.done; sayReading(); }
        };
        // only the first read says so on the system (a notification); a later one has a list to show and runs without a task.
        // Where the page holds a task already, the native read asks for none: it would take the place of that one
        const options = { announce: firstRead && !held.task };
        const finish = await nativeRead(place, state, known, onEvent, options);
        if (finish?.status === 'cancelled') return;
        if (finish?.status !== 'done' || !result) throw new Error(finish?.why || 'The library could not be read');
        state = { ...result.state, hashes: finish.hashes };
        result.state = state;
        const wantsAlbumBook = (inputs) => Object.values(inputs?.songJson?.doc?.tabs || {}).some((e) => e && typeof e === 'object' && (typeof e.book === 'string' || e.startPage != null));
        const byPath = new Map(result.roots.map((r) => [r.path, r]));
        const booksOfAlbum = new Map();   // album folder -> its book roots (`<Album>/Books/<name>`)
        for (const b of result.roots) {
            if (b.kind !== 'book') continue;
            const m = /^(.*)\/Books\/[^/]+$/.exec(b.path);
            if (m) (booksOfAlbum.get(m[1]) || booksOfAlbum.set(m[1], []).get(m[1])).push(b);
        }
        let missing = 0;
        for (const r of result.roots) {
            if (r.hidden || r.kind === 'both-markers' || songs.has(r.path)) continue;
            const bookRoot = r.parentBook ? byPath.get(r.parentBook) : null;
            const albumBookRoots = !r.parentBook && r.kind !== 'book' ? booksOfAlbum.get(r.path.slice(0, r.path.lastIndexOf('/'))) || [] : [];
            const book = bookPrintOf(bookRoot, albumBookRoots);
            const vc = viewCache.get(r.path);
            if (vc && vc.fingerprint === r.fingerprint && vc.book === book) continue;
            const old = keptInputs.get(r.path);
            if (old && old.fingerprint === r.fingerprint && (old.book === book || (!old.inputs?.albumBooks?.length && !wantsAlbumBook(old.inputs)))) continue;
            delete known[r.path];
            missing++;
        }
        if (missing) {
            const retry = await nativeRead(place, state, known, (m) => { if (m.type === 'song') songs.set(m.path, m); }, options);
            if (retry?.status === 'cancelled') return;
            if (retry?.status !== 'done') throw new Error(retry?.why || 'The library could not be read');
            state = { ...result.state, hashes: retry.hashes };
            result.state = state;
        }
        const load = (r, ctx) => {
            const fresh = songs.get(r.path)?.inputs || null;
            const book = bookPrintOf(ctx.bookRoot, ctx.albumBookRoots);
            const old = keptInputs.get(r.path);
            const saved = !fresh && old && old.fingerprint === r.fingerprint && (old.book === book || (!old.inputs?.albumBooks?.length && !wantsAlbumBook(old.inputs))) ? old : null;
            const res = loadSongView(r, { ...ctx, inputs: fresh || saved?.inputs || null });
            if (fresh) pending.put.push({ path: r.path, fingerprint: r.fingerprint, book, format: NATIVE_INPUTS_FORMAT, inputs: fresh });
            else if (saved) pending.keep.add(r.path);
            return res;
        };
        const before = { kept: keptInputs, stored: storedInputPaths };
        await finishTree(result, load, firstRead, pending);
        const next = new Map();
        for (const p of pending.keep) next.set(p, before.kept.get(p));
        for (const row of pending.put) next.set(row.path, row);
        keptInputs = next; storedInputPaths = new Set(next.keys());
        if (isDesktopFolder(store)) void backfillSongJsonIndex(store, result.roots, keptInputs).catch((err) => console.warn('[library] song.json index backfill failed', err));
        if (isDesktopFolder(store)) void backfillBookIndex(store, result.roots).catch((err) => console.warn('[library] book.json index backfill failed', err));
        // not on a server, where each song saved is a request of several seconds
        if (!store.prepareRead) void backfillAutoMapVersion(store, result.roots, keptInputs, { failedPaths: failedAutoMapPaths }).catch((err) => console.warn('[library] autoMapVersion backfill failed', err));
    }

    const isDesktopFolder = (s) => {
        if (s?.libraryPlace?.kind !== 'folder' || !globalThis.window?.__TAURI__?.core?.invoke) return false;
        const ua = globalThis.navigator?.userAgent || '';
        return !/iphone|ipad|ipod|android/i.test(ua) && !(globalThis.navigator?.maxTouchPoints > 1 && /macintosh/i.test(ua));
    };

    /** From a reconcile to the list: every song folder's view, the view cache and the state saved. */
    async function finishTree(result, load, firstRead, pending = null) {
        const byPath = new Map(result.roots.map((r) => [r.path, r]));
        const booksOfAlbum = new Map();   // album folder -> its book roots (`<Album>/Books/<name>`)
        for (const b of result.roots) {
            if (b.kind !== 'book') continue;
            const m = /^(.*)\/Books\/[^/]+$/.exec(b.path);
            if (m) (booksOfAlbum.get(m[1]) || booksOfAlbum.set(m[1], []).get(m[1])).push(b);
        }
        const next = new Map();
        if (firstRead) { views = next; reading.total = result.roots.filter((r) => !r.hidden && r.kind !== 'both-markers').length; sayReading(); }
        const todo = result.roots.filter((r) => !r.hidden && r.kind !== 'both-markers');
        let at = 0, failure = null;
        const readOne = (r) => {
            const bookRoot = r.parentBook ? byPath.get(r.parentBook) : null;
            const albumBookRoots = !r.parentBook && r.kind !== 'book' ? booksOfAlbum.get(r.path.slice(0, r.path.lastIndexOf('/'))) || [] : [];
            const { view } = load(r, { cache: viewCache, bookRoot, albumBookRoots });
            next.set(r.path, applySyncs(view, knownSyncs));
        };
        const worker = async () => {
            while (!failure && at < todo.length) {
                try { readOne(todo[at++]); } catch (err) { failure ||= { err }; }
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
        /** Lists a server library from the device's copy of it, without waiting for the server; `refresh` then brings it up to date.
         *  Does nothing once the tree is read, while a read is running, or where there is no copy. */
        readSaved() {
            if (!on() || lastState || started) return savedRead || Promise.resolve(false);
            savedRead ||= (async () => {
                await ensureStore();
                const place = await store.savedPlace?.();
                if (!place) return false;
                await readTree(false, place);
                return true;
            })().finally(() => { savedRead = null; });
            return savedRead;
        },
        /** How far the first read of the library is: { current, total } (total 0 while the folders are still being listed), or null when none is running. */
        readingProgress() { return reading ? { ...reading } : null; },
        /** True when this library already has a saved index from an earlier read. */
        async hasSavedIndex() {
            if (!on()) return false;
            try { await ensureStore(); } catch { return false; }
            return Boolean(state?.table);
        },
        /** Where this library lives: { kind: 'folder', root } or { kind: 'app-storage' }; null before the store is opened. */
        place() { return store?.libraryPlace || (store ? { kind: 'app-storage', root: null } : null); },
        /** The open store (for moving the library: libraryLocation.moveLibrary). Null before it is opened. */
        currentStore() { return store; },
        localStore() { return store; },
        /** Opens the stores and reads the tree. Does nothing where this device keeps no library. Calls in progress are shared, except with `fresh`
         *  (after writes made without a reread): that waits for the running read, which may have passed those folders already, and reads again. */
        refresh({ fresh = false } = {}) {
            if (!on()) return Promise.resolve(false);
            if (savedRead) return savedRead.catch(() => {}).then(() => this.refresh({ fresh }));
            if (fresh && started) return started.catch(() => {}).then(() => this.refresh());
            if (!started) started = refreshNow().then(() => true).finally(() => { started = null; });
            return started;
        },
        /** Clears the cached folder index so the next `refresh()` re-reads every song folder fresh from disk. */
        async clearIndex() {
            if (!on()) return 0;
            if (started) await started.catch(() => {});
            await ensureStore();
            const count = (await cache.loadInputs()).length || viewCache.size || (state?.table ? 1 : 0);
            await cache.clearIndex();
            state = null; lastState = null; keptInputs = new Map(); storedInputPaths = new Set();
            views = new Map(); roots = []; issues = []; unfiled = [];
            viewCache.clear();
            return count;
        },
        /** Songs and books, as merged views, ordered by path. Empty where this device keeps no library or before the first refresh. */
        listSongs() { return on() ? [...views.values()].sort((a, b) => (a.path < b.path ? -1 : 1)) : EMPTY; },
        getSong(path) { return on() ? views.get(path) ?? null : null; },
        /** Bytes of one file in the library (read only). Null where this device keeps no library or before the first refresh. */
        async readFile(path) { return on() && store && !store.absent?.(path) ? store.read(path) : null; },
        /** A range-read byte source over one file, `{ name, size, read(start, end) }`, so an archive is opened in place and never read whole. Null where this device keeps no library, before the first refresh or for a missing file. */
        async fileSource(path) {
            if (!on() || !store) return null;
            const entry = store.known?.(path) || await store.stat(path);
            return entry ? { name: path.slice(path.lastIndexOf('/') + 1), ...storeSource(store, path, entry.size, entry.version) } : null;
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
            await this.loadSyncs(path);
            return true;
        },
        /** Reads the sync points a song's packs hold into its view (see packSyncs.js). Opening a song does this. */
        async loadSyncs(path) {
            const view = on() && store ? views.get(path) : null;
            if (!view) return;
            await readViewSyncs(store, view, knownSyncs);
            applySyncs(view, knownSyncs);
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
        /** Fills the details of a path song's tab that song.json lacks (see writeTabDetails), then reads the tree again. Null where this device keeps no library or for an unknown song. */
        async setTabDetails(path, req, { reread = true } = {}) {   // reread false: the caller changes several and calls refresh({ fresh: true }) once
            const view = on() && store ? views.get(path) : null;
            if (!view) return null;
            const out = await writeTabDetails(store, view, req, baseFor(path));
            if (out.ok && reread) { if (started) await started.catch(() => {}); await this.refresh(); }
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
            if (out.ok && out.pack?.added && req.pack?.data) {
                // a pack's scores carry their tuning, string count and audio only inside the file: read them now so song.json lists them as it does for a loose tab
                try {
                    const { packScoreDetails } = await import('./folderLibraryTabMeta.js');
                    const found = await packScoreDetails(req.pack.data);
                    if (found.length) await updateSongJson(store, out.path, (doc) => { for (const { sha256, details } of found) doc.tabs[sha256] = fillTabDetails({ ...(doc.tabs[sha256] ?? {}) }, details); });
                } catch (err) { console.warn('The details of the pack\'s scores were not saved:', err); }
            }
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
        /** What a browser on Remote access starts from (webSeed.js): the recents and, with `index`, the saved state and song inputs. */
        async exportCache({ index = false } = {}) {
            if (!on()) return null;
            await ensureStore();
            const recents = (await loadCachedRecents()) || [];
            return index ? { state: await cache.load(), inputs: await cache.loadInputs(), recents } : { recents };
        },
        // ---- recents (in this device's cache database, never in the library folder); each call is null where this device keeps no library ----
        /** Records an open of a path song in the cache (newest first, one entry per path, the last 15). */
        recordOpen(path, sha256 = null) {
            if (!on() || !path) return Promise.resolve(null);
            return withRecentsLock(async () => {
                await ensureStore();
                const cur = (await loadCachedRecents()) || [];
                const open = { path, sha256: sha256 || null, openedAt: Date.now() };
                const next = [open, ...cur.filter((e) => e.path !== path)]
                    .sort((a, b) => b.openedAt - a.openedAt)
                    .slice(0, RECENTS_LIMIT);
                await cache.putKv(RECENTS_KV_KEY, next);
                return open;
            });
        },
        /** Removes a path from cached recents. { entry } (null when not listed) or null when there are no cached recents or this device keeps no library. */
        removeRecent(path) {
            if (!on() || !path) return Promise.resolve(null);
            return withRecentsLock(async () => {
                await ensureStore();
                const cur = await loadCachedRecents();
                if (!Array.isArray(cur)) return null;
                const entry = cur.find((e) => e.path === path) || null;
                await cache.putKv(RECENTS_KV_KEY, cur.filter((e) => e.path !== path));
                return { entry };
            });
        },
        /** Empties cached recents. { entries } (what was there) or null when there are no cached recents or this device keeps no library. */
        clearRecents() {
            if (!on()) return Promise.resolve(null);
            return withRecentsLock(async () => {
                await ensureStore();
                const cur = await loadCachedRecents();
                if (!Array.isArray(cur)) return null;
                await cache.putKv(RECENTS_KV_KEY, []);
                return { entries: cur };
            });
        },
        /** Undo: puts removed entries back into cached recents. Null where this device keeps no library. */
        restoreRecents(entries) {
            if (!on()) return Promise.resolve(null);
            const back = (entries || []).filter((e) => e && typeof e.path === 'string' && e.path && typeof e.openedAt === 'number' && Number.isFinite(e.openedAt))
                .map(({ path, sha256 = null, openedAt }) => ({ path, sha256: sha256 || null, openedAt }));
            if (!back.length) return Promise.resolve(null);
            return withRecentsLock(async () => {
                await ensureStore();
                const cur = (await loadCachedRecents()) || [];
                const byPath = new Map(cur.map((e) => [e.path, e]));
                for (const e of back) {
                    const have = byPath.get(e.path);
                    if (!have || e.openedAt > have.openedAt) byPath.set(e.path, e);
                }
                const next = [...byPath.values()].sort((a, b) => b.openedAt - a.openedAt || (a.path < b.path ? -1 : 1)).slice(0, RECENTS_LIMIT);
                await cache.putKv(RECENTS_KV_KEY, next);
                return { entries: next };
            });
        },
        /** Cached recents, newest first: [{ path, sha256, openedAt }]. */
        readRecents(limit = RECENTS_LIMIT) {
            if (!on()) return Promise.resolve(null);
            return withRecentsLock(async () => {
                await ensureStore();
                const cur = await loadCachedRecents();
                return (cur || []).slice(0, limit || RECENTS_LIMIT);
            });
        },
        /** Every `_library/setlists` record that can be read: [{ id, name, createdAt, updatedAt, entries: [{ id, path, sha256 }] }]. Null where this device keeps no library. */
        async readSetlists() {
            if (!on()) return null;
            const st = await ensureStore();
            const copy = await st.deviceCopy?.();
            const { records } = await listRecords(copy || st, 'setlist');
            const byId = new Map(records.filter((r) => r.problems.every((p) => p === 'newer-version')).map((r) => [r.doc.id, r.doc]));
            if (copy) {
                for (const [id, edit] of setlistEdits) {
                    if (edit.n <= copySetlists) setlistEdits.delete(id);
                    else if (edit.doc) byId.set(id, edit.doc);
                    else byId.delete(id);
                }
            }
            return [...byId.values()];
        },
        /** Changes one setlist record (created when it is not there) with a per-entry merge on a conflict; `change(doc)` edits or returns the document. Null where this device keeps no library. */
        async saveSetlist(id, change) {
            if (!on()) return null;
            const { doc } = await saveSetlist(await ensureStore(), id, change);
            setlistEdits.set(id, { doc, n: ++setlistWrites });
            return doc;
        },
        /** Deletes one setlist record. Null where this device keeps no library. */
        async deleteSetlist(id) {
            if (!on()) return null;
            await deleteRecord(await ensureStore(), 'setlist', setlistFileStem(id));
            setlistEdits.set(id, { doc: null, n: ++setlistWrites });
            return true;
        },
        /** Every `_library/pins` record: { artists: [name], composers, pieces, unreadable, problems }. Null where this device keeps no library. */
        /** The library's store for the Classical tab archive (classtab/archive.js); null where this device keeps no library. */
        async classtabStore() { return on() ? ensureStore() : null; },
        async readPins() {
            if (!on()) return null;
            const from = await ensureStore();
            return readPins((pinWrites === copyHas && await from.deviceCopy?.()) || from);
        },
        /** Pins (`pinned: true`) or unpins an artist by name in `_library/pins` (synced with the library, one file per pin). Null where this device keeps no library. */
        async pinArtist(name, pinned) {
            if (!on()) return null;
            const spec = { kind: 'artist', name };
            pinWrites++;
            if (pinned) await pinRecord(await ensureStore(), spec); else await unpinRecord(await ensureStore(), spec);
            return true;
        },
        /** Pins or unpins a Classical tab composer ({ kind: 'composer', name }) or piece ({ kind: 'piece', composer, name: title }) in `_library/pins`. Null where this device keeps no library. */
        async pinKind(spec, pinned) {
            if (!on()) return null;
            pinWrites++;
            if (!['composer', 'piece'].includes(spec?.kind)) return null;
            if (pinned) await pinRecord(await ensureStore(), spec); else await unpinRecord(await ensureStore(), spec);
            return true;
        },
        /** The library's own store and a small key-value table of the cache database (this device only, in no backup). Null where this device keeps no library. */
        async storeContext() {
            if (!on()) return null;
            const st = await ensureStore();
            return { store: st, kv: { get: (k) => cache.getKv(k), put: (k, v) => cache.putKv(k, v), delete: (k) => cache.deleteKv(k) } };
        },
        // ---- backup and restore of the tree (wiring step 6, storage/treeBackup.js); null where this device keeps no library ----
        /** Every file a backup carries (the song tree and `_library/`, this device's recents only): { device, files: [{ path, size, sha256, data }], skipped: [{ path, reason }] }. `keep(path, bytes)` may move the bytes to disk. Reads only. */
        async backupTree({ keep, onProgress = () => {} } = {}) {
            if (!on()) return null;
            const device = deviceId || deviceName();
            const st = await ensureStore();
            const out = await collectTree(st, { device, keep, onProgress });
            return { device, ...out };
        },
        /** Restores backup entries ([{ path, size, sha256 }], `read(entry)` gives the bytes) into this library's own store: create-only, verified, nothing replaced. Reads the tree again after a write. Null where this device keeps no library. */
        async restoreTree(entries, read, opts = {}) {
            if (!on()) return null;
            const out = await restoreTreeFiles(await ensureStore(), entries, read, opts);
            if (!opts.dryRun && out.counts.added) { if (started) await started.catch(() => {}); await this.refresh(); }
            return out;
        },
        /** What the store holds, for Settings and the backup card: { entries: [{ path, size }], counts, usage }. One listing, no file is read. Null where this device keeps no library or before the store is open. */
        async stats() {
            if (!on() || !store) return null;
            const entries = (await store.list('')).map((e) => ({ path: e.path, size: e.size }));
            return { entries, counts: libraryCounts(entries, [...views.values()]), usage: libraryUsage(entries) };
        },
        // ---- export (wiring step 6, storage/folderExport.js); null where this device keeps no library or for an unknown song. Nothing is written to the library. ----
        /** "Export as .mpak" for one path song: { blob, filename, manifest, warnings, counts } (a spec-valid single pack built from the merged view). Throws when the song has no readable score. */
        async exportMpak(path, options) {
            const view = on() && store ? views.get(path) : null;
            return view ? exportSongAsMpak(store, await viewWithSyncs(store, view), options) : null;
        },
        // ---- the song's guitar rig (rig/rigFile.js); null where this device keeps no library or for an unknown song
        async songRig(path) {
            const view = on() && store ? views.get(path) : null;
            return view ? readSongRig(store, view) : null;
        },
        /** Writes the song's own rig file, or removes it with null bytes. */
        async writeSongRig(path, bytes) {
            if (!on() || !store || !views.has(path)) return null;
            const file = `${path}/${SONG_RIG_FILE}`;
            if (bytes) await store.write(file, bytes);
            else await store.delete(file);
            return { ok: true };
        },
        /** Bulk export of songs (all, or the `views` given) as packs, each handed to `sink({ name, filename, blob, path })` as it is made (see exportTreeAsMpaks). */
        async exportAll({ sink, onProgress, views: chosen } = {}) {
            if (!on() || !store) return null;
            return exportTreeAsMpaks(store, chosen ?? this.listSongs(), { sink, onProgress, prepare: (view) => viewWithSyncs(store, view) });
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
                case 'groupStems': out = await housekeeping.groupLooseStems(store, snap, ctx, req, baseFor(path)); break;
                case 'relink': out = await housekeeping.relinkEntry(store, snap, ctx, req, baseFor(path)); break;
                case 'moveUnfiled': out = await housekeeping.moveUnfiled(store, snap, req); break;
                case 'keepRow': out = await housekeeping.keepRow(store, req.row, req.action, baseFor(req.action?.ignore?.folder)); break;
                case 'removeRecording': out = await housekeeping.removeRecording(store, snap, ctx, req, baseFor(path)); break;
                case 'removeAudio': out = await housekeeping.removeAudio(store, snap, ctx, req, baseFor(path)); break;
                case 'moveVideo': out = await housekeeping.moveVideo(store, ctx, req, baseFor(path)); break;
                case 'removeVideo': out = await housekeeping.removeVideo(store, snap, ctx, req, baseFor(path)); break;
                case 'removeMissing': out = await housekeeping.removeMissing(store, ctx, req, baseFor(path)); break;
                case 'removeMissingSync': out = await housekeeping.removeMissingSync(store, ctx, req, baseFor(path)); break;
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
            const followed = await followMove(store, { from: plan.from, to: plan.to, songs: plan.songs, kv: { get: (k) => cache.getKv(k), put: (k, v) => cache.putKv(k, v) } });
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
            const followed = run.ok ? await followMove(store, { from: plan.from, to: plan.to, songs: [plan.from], kv: { get: (k) => cache.getKv(k), put: (k, v) => cache.putKv(k, v) } }) : {};
            if (started) await started.catch(() => {});
            await this.refresh();
            return { ...run, ...followed, from: plan.from, to: plan.to };
        },
        /** What merging the album or artist `from` into the existing folder `to` would do (storage/folderMerge.js). Writes nothing. */
        async planMerge(from, to) {
            if (!on() || !store || !lastState) return null;
            return planFolderMerge(store, { files: await store.list(`${from}/`), known: Object.keys(lastState.table || {}), roots, from, to });
        },
        /** Applies a plan from planMerge, only with `confirmed: true`; references follow each moved/combined path (and the artist pin), and the tree is read again. */
        async applyMerge(plan, { confirmed = false, typed } = {}) {
            if (!on() || !store || !lastState) return null;
            const run = await runFolderMerge(store, plan, { confirmed, typed });
            if (!run.ok) { if (run.moved?.length) { if (started) await started.catch(() => {}); await this.refresh(); } return { ...run, from: plan?.from, to: plan?.to }; }
            const kv = { get: (k) => cache.getKv(k), put: (k, v) => cache.putKv(k, v) };
            const updated = { setlists: 0, recents: 0, kept: 0, pins: 0 };
            const warnings = [];
            const mergeFollow = (f) => {
                for (const k of Object.keys(updated)) updated[k] += f.updated?.[k] || 0;
                warnings.push(...(f.warnings || []));
            };
            for (const m of plan.songMoves || []) mergeFollow(await followMove(store, { from: m.from, to: m.to, kv }));
            if (plan.level === 'artist') mergeFollow(await followMove(store, { from: plan.from, to: plan.to, kv }));
            if (started) await started.catch(() => {});
            await this.refresh();
            return { ...run, updated, warnings, from: plan.from, to: plan.to, songMoves: plan.songMoves };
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
         * Delete all data: closes the library and removes the IndexedDB store's and the cache's databases (never `majestictab_db`). It deletes no file in a
         * folder; the app's private files are removed by utils/eraseDeviceData.js, and a library outside them stays.
         * The caller has already had the person's confirmation. Where this device keeps no library it does nothing at all and answers null. Resolves { deleted: [database names] }.
         */
        async eraseAll() {
            if (!on()) return null;
            store?.close?.(); cache?.close(); store = null; cache = null; started = null;   // only the IndexedDB store has close()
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
        close() { store?.close?.(); cache?.close(); store = null; cache = null; },
    };
}

/** Developer hook: `window.majesticFolderLibrary` is the library, for looking at the result in the console. */
export function installFolderLibraryHook(target = globalThis, deps = {}) {
    if (!isFolderLibraryEnabled()) return null;
    // where the library lives on this device (libraryLocation.js): the app's folder
    const createStore = deps.createStore || (async () => (await import('./libraryLocation.js')).libraryStoreForThisDevice());
    const lib = createFolderLibrary({ ...deps, createStore });
    target.majesticFolderLibrary = lib;
    return lib;
}
