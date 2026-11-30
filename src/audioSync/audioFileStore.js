// audioFileStore.js
// On-device storage for audio files the user syncs a score to. Kept in its own IndexedDB database so these large
// blobs stay apart from the tab library (fileStore.js) and its backup and wipe code. Records:
//   { id, name, type, size, durationMs, fingerprint, peaks (Uint8Array|null), songKeys: [string], savedAt,
//     generatedFrom ({ tool, sourceId } when the app made the file from another one, such as a backing track), data (ArrayBuffer) }
// The audio is kept as an ArrayBuffer, which every platform webview can store (Blob support in IndexedDB is not
// uniform).

const DB_NAME = 'majestictab_audio';
const DB_VERSION = 1;
const STORE = 'audio_files';

/** Largest file accepted. The whole file is held in memory while it is saved and decoded for its peaks. */
export const MAX_AUDIO_BYTES = 250 * 1024 * 1024;

const FINGERPRINT_BYTES = 1024 * 1024;

import { isPathKey, isPathAudioId, pathAudioList, pathAudioFile, pathSaveAudio } from '../folderLibraryPlayer.js';
import { libraryHere } from '../libraryHere.js';
import { isPackKey } from '../mpakSession.js';

let dbPromise = null;

function getDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            reject(new Error('IndexedDB is not supported in this environment.'));
            return;
        }
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
}

async function request(mode, run) {
    const db = await getDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = run(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req?.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

/** Content fingerprint: SHA-256 of the file size and its first megabyte, as hex. Cheap, and stable across renames. */
export async function fingerprintOf(arrayBuffer) {
    return fingerprintOfHead(arrayBuffer.byteLength, new Uint8Array(arrayBuffer, 0, Math.min(arrayBuffer.byteLength, FINGERPRINT_BYTES)));
}

/** The same fingerprint from a file's size and its first megabyte alone, so a file in an archive is compared without reading it whole. */
export async function fingerprintOfHead(size, headBytes) {
    const head = headBytes.subarray(0, FINGERPRINT_BYTES);
    const sizeBytes = new TextEncoder().encode(`${size}:`);
    const joined = new Uint8Array(sizeBytes.length + head.length);
    joined.set(sizeBytes);
    joined.set(head, sizeBytes.length);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', joined));
    return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

export function newAudioId() {
    return crypto.randomUUID ? crypto.randomUUID() : `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

const stripData = ({ data, ...meta }) => meta;

// The metadata of every file, kept in memory. Reading it from the database means walking every record, audio included
// (gigabytes on a big library), and a save, a pack check or a bulk import row asks for it each time. One walk per
// session fills it; every write below keeps it current. `null` until the first list.
let metaCache = null;
let metaLoading = null;

let pendingOps = []; // writes that land while the first walk is running: it may have read the record before they did

const cacheSet = (rec) => {
    if (!rec) return;
    const meta = stripData(rec);
    if (metaCache) metaCache.set(rec.id, meta); else if (metaLoading) pendingOps.push(() => metaCache.set(rec.id, meta));
};
const cacheDelete = (id) => {
    if (metaCache) metaCache.delete(id); else if (metaLoading) pendingOps.push(() => metaCache.delete(id));
};

async function loadMetaCache() {
    if (metaCache) return metaCache;
    metaLoading ||= (async () => {
        const db = await getDb();
        const all = await new Promise((resolve, reject) => {
            const out = new Map();
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) return;
                out.set(cursor.value.id, stripData(cursor.value));
                cursor.continue();
            };
            tx.oncomplete = () => resolve(out);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
        metaCache = all;
        for (const op of pendingOps) op();
        pendingOps = [];
        return all;
    })().finally(() => { metaLoading = null; });
    return metaLoading;
}

/**
 * Stores `fileData` for a song. If a file with the same fingerprint is already stored it is reused (and linked to
 * the song) instead of saved twice. `info` carries what the caller measured: `{ durationMs, peaks }`.
 * Returns the metadata record (no audio).
 */
export async function saveAudioFile({ name, type, data, songKey, durationMs = null, peaks = null, id = null, generatedFrom = null, role = null }) {
    if (isPathKey(songKey) && !isPathAudioId(id)) {   // folder library: a file in the song folder and a recordings entry, never a record in this store
        if (data.byteLength > MAX_AUDIO_BYTES) throw new Error('That audio file is too large');
        return pathSaveAudio(songKey, { name, type, data, durationMs, role });
    }
    // a browser without its library flag keeps only what an opened pack carries (libraryHere.js)
    if (!libraryHere() && !isPackKey(songKey)) throw new Error('Recordings are kept only in a library');
    if (isPathKey(songKey) || isPathAudioId(id)) throw new Error('Adding audio to a song in the folder library is not available yet');
    if (data.byteLength > MAX_AUDIO_BYTES) throw new Error('That audio file is too large');
    const fingerprint = await fingerprintOf(data);
    const existing = (await listAudioFiles()).find(r => r.fingerprint === fingerprint && r.size === data.byteLength);
    if (existing && !id) {
        if (songKey && !existing.songKeys.includes(songKey)) await linkAudioFile(existing.id, songKey);
        return { ...existing, songKeys: songKey && !existing.songKeys.includes(songKey) ? [...existing.songKeys, songKey] : existing.songKeys };
    }
    const record = {
        id: id || newAudioId(), name, type: type || 'audio/mpeg', size: data.byteLength, durationMs, fingerprint,
        peaks: peaks || null, songKeys: songKey ? [songKey] : [], savedAt: Date.now(), data
    };
    if (generatedFrom) record.generatedFrom = generatedFrom;
    await request('readwrite', s => s.put(record));
    cacheSet(record);
    return stripData(record);
}

/** Metadata of every stored file (no audio), newest first. */
export async function listAudioFiles() {
    const cache = await loadMetaCache();
    return [...cache.values()].map((m) => ({ ...m, songKeys: [...(m.songKeys || [])] })).sort((a, b) => b.savedAt - a.savedAt);
}

export async function listAudioFilesForSong(songKey) {
    if (isPathKey(songKey)) return pathAudioList(songKey) || [];   // folder library: the song's recordings from the merged view
    return (await listAudioFiles()).filter(r => r.songKeys.includes(songKey));
}

export async function getAudioMeta(id) {
    if (isPathAudioId(id)) { const f = await pathAudioFile(id); if (!f) return null; const { data, ...meta } = f; return meta; }
    const rec = await request('readonly', s => s.get(id));
    return rec ? stripData(rec) : null;
}

/** The full record including `data`, or null. */
export async function getAudioFile(id) {
    if (isPathAudioId(id)) return pathAudioFile(id);   // folder library: the file in the song folder, or an entry of one of its packs read in place
    return (await request('readonly', s => s.get(id))) || null;
}

export async function linkAudioFile(id, songKey) {
    if (isPathAudioId(id)) return;   // folder library: the library's audio is not a record of this store
    const rec = await getAudioFile(id);
    if (!rec || rec.songKeys.includes(songKey)) return;
    rec.songKeys = [...rec.songKeys, songKey];
    await request('readwrite', s => s.put(rec));
    cacheSet(rec);
}

/** Moves a file's link from one song key to another (the file is kept). */
export async function relinkAudioFile(id, fromKey, toKey) {
    if (isPathAudioId(id)) return;   // folder library: the library's audio is not a record of this store
    const rec = await getAudioFile(id);
    if (!rec) return;
    rec.songKeys = [...new Set([...rec.songKeys.filter(k => k !== fromKey), toKey])];
    await request('readwrite', s => s.put(rec));
    cacheSet(rec);
}

/** Removes the file for a song; the audio itself is deleted when no song uses it any more. */
export async function unlinkAudioFile(id, songKey) {
    if (isPathAudioId(id)) return;   // folder library: the library's audio is not a record of this store
    const rec = await getAudioFile(id);
    if (!rec) return;
    rec.songKeys = rec.songKeys.filter(k => k !== songKey);
    if (rec.songKeys.length) { await request('readwrite', s => s.put(rec)); cacheSet(rec); }
    else { await request('readwrite', s => s.delete(id)); cacheDelete(id); }
}

/** Writes a complete record as it is (used when restoring a backup, which keeps the original id). */
export async function putAudioRecord(record) {
    await request('readwrite', s => s.put(record));
    cacheSet(record);
}

/** Stores the waveform of a file that was restored without one. */
export async function setAudioPeaks(id, peaks, durationMs = null) {
    if (isPathAudioId(id)) return;   // folder library: the library's audio is not a record of this store
    const rec = await getAudioFile(id);
    if (!rec) return;
    rec.peaks = peaks;
    if (durationMs !== null && rec.durationMs == null) rec.durationMs = durationMs;
    await request('readwrite', s => s.put(rec));
    cacheSet(rec);
}

/** Deletes an audio file record by id. */
export async function deleteAudioFile(id) {
    await request('readwrite', s => s.delete(id));
    cacheDelete(id);
}

export async function clearAllAudioFiles() {
    await request('readwrite', s => s.clear());
    metaCache?.clear();
    pendingOps = [];
}

/**
 * Deletes the whole audio database (Remove the old library, oldLibraryRemoval.js). Clearing its records leaves WebKit's database file at its full size
 * (gigabytes) and keeps the storage process busy; deleting the database removes the file at once. The next use opens a new, empty one.
 * Falls back to clearing the records when the database cannot be deleted.
 */
export async function deleteAudioDatabase() {
    const open = dbPromise;
    dbPromise = null;
    try { (await open)?.close(); } catch { /* not open */ }
    metaCache?.clear();
    pendingOps = [];
    if (typeof indexedDB === 'undefined') return;
    const deleted = await new Promise((resolve) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = () => resolve(true);
        req.onerror = () => resolve(false);
        req.onblocked = () => {};   // another connection closes first; onsuccess follows
    });
    if (!deleted) await clearAllAudioFiles();
    return deleted;
}

/** Cheap change detector for a file: its fingerprint covers the content, the size guards against truncation. */
export const audioFingerprint = (meta) => `${meta.size || 0}:${meta.fingerprint || ''}`;

const REMOVED_AUDIO_KEY = 'majestictab_removed_audio';

function readRemovedAudioMap() {
    try { return JSON.parse(localStorage.getItem(REMOVED_AUDIO_KEY) || '{}') || {}; } catch { return {}; }
}

function writeRemovedAudioMap(map) {
    try {
        if (Object.keys(map).length) localStorage.setItem(REMOVED_AUDIO_KEY, JSON.stringify(map));
        else localStorage.removeItem(REMOVED_AUDIO_KEY);
    } catch { /* storage unavailable */ }
}

/** Remember that the user explicitly removed an audio file from `songKey`, so hybrid sync removes it remotely instead of restoring it. */
export function recordRemovedAudio(songKey, { name, size = 0 } = {}) {
    if (!songKey || !name) return;
    const k = String(songKey).toLowerCase();
    const map = readRemovedAudioMap();
    const list = Array.isArray(map[k]) ? map[k] : [];
    if (!list.some((x) => x.name === name && (x.size || 0) === (size || 0))) {
        list.push({ name, size: size || 0 });
        map[k] = list;
        writeRemovedAudioMap(map);
    }
}

export function getRemovedAudio(songKey) {
    if (!songKey) return [];
    const list = readRemovedAudioMap()[String(songKey).toLowerCase()];
    return Array.isArray(list) ? list : [];
}

export function clearRemovedAudio(songKey) {
    if (!songKey) return;
    const k = String(songKey).toLowerCase();
    const map = readRemovedAudioMap();
    if (k in map) {
        delete map[k];
        writeRemovedAudioMap(map);
    }
}
