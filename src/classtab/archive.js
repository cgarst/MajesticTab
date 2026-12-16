// classtab/archive.js
// The Classtab archive. The ZIP lives in one place only: `classtab/archive` in the library folder, so every device that
// shares the folder uses the same file. Nothing is copied into the device's own storage; the bytes and the parsed catalog
// are held in memory while the app runs, and tabs and MIDI files are read out of them on demand.
// Songs added to the library are copies and never refer back to the archive.

import { parseClasstabIndex, catalogCounts } from './parse.js';
import { getFolderLibrary } from '../folderLibraryPath.js';

export const ARCHIVE_PATH = 'classtab/archive';
const INDEX_FILE = 'index_old.htm';
const MIN_PIECES = 3000;

// Earlier versions kept their own copy on the device; it is not used any more
try { globalThis.indexedDB?.deleteDatabase('majestictab_classtab'); } catch { /* storage unavailable */ }

export class ClasstabError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'ClasstabError';
        this.code = code;
    }
}

const fflate = () => {
    const f = globalThis.fflate;
    if (!f?.unzipSync) throw new ClasstabError('The ZIP reader is not available.', 'no-zip-reader');
    return f;
};

let held = null;   // { store, version, zip, record }: the file as last read; record is null when it is not the archive
let loading = null;
const listeners = new Set();
const changed = () => listeners.forEach((fn) => { try { fn(); } catch { /* a listener failing must not stop the others */ } });
const libraryStore = async () => (await getFolderLibrary()?.classtabStore?.()) || null;
const updatedAtOf = (info) => Date.parse(info?.modifiedTime) || Date.now();

/** The library folder's archive, read again only when the file changed. Null when there is none. */
async function load() {
    const store = await libraryStore();
    const info = store && await store.stat(ARCHIVE_PATH);
    if (!info) { held = null; return null; }
    if (held?.store === store && held.version === info.version) return held;
    loading ||= (async () => {
        const zip = await store.read(ARCHIVE_PATH);
        let record = null;
        try { record = { ...readCatalogFromZip(zip), updatedAt: updatedAtOf(info), bytes: zip.byteLength }; } catch (e) { console.warn('[Classtab] The archive in the library folder could not be read:', e); }
        held = { store, version: info.version, zip: record ? zip : null, record };
        return held;
    })().finally(() => { loading = null; });
    return loading;
}

/** Called with no arguments after the archive is installed or removed. Returns an unsubscribe function. */
export function onArchiveChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

/** The parsed catalog record: { composers, counts, updatedAt, bytes, prefix, sizes } or null. */
export async function getCatalogRecord() {
    try { return (await load())?.record || null; } catch (e) { console.warn('[Classtab] The archive could not be read:', e); return null; }
}

export async function hasArchive() {
    return Boolean(await getCatalogRecord());
}

/** Unzip just the catalog page. Throws a ClasstabError when the bytes are not the Classtab archive. */
export function readCatalogFromZip(bytes) {
    let files;
    const sizes = {};
    try {
        files = fflate().unzipSync(bytes, {
            filter: (f) => {
                const base = f.name.slice(f.name.lastIndexOf('/') + 1);
                if (/\.(txt|mid)$/i.test(base)) sizes[f.name] = f.originalSize;
                return base === INDEX_FILE;
            }
        });
    } catch (e) {
        if (e instanceof ClasstabError) throw e;
        throw new ClasstabError("That file isn't the Classtab archive. It needs to contain index_old.htm.", 'bad-zip');
    }
    const indexName = Object.keys(files).find((n) => n.endsWith(INDEX_FILE));
    if (!indexName) throw new ClasstabError("That file isn't the Classtab archive. It needs to contain index_old.htm.", 'no-index');
    const html = new TextDecoder('windows-1252').decode(files[indexName]);
    const composers = parseClasstabIndex(html);
    const counts = catalogCounts(composers);
    if (counts.pieces < MIN_PIECES) {
        throw new ClasstabError("That file isn't the Classtab archive. It needs to contain index_old.htm.", 'too-small');
    }
    const prefix = indexName.slice(0, indexName.length - INDEX_FILE.length);
    return { composers, counts, prefix, sizes };
}

/** How the new catalog differs from the old: pieces that were not there, and pieces whose tab changed. */
export function diffCatalogs(oldRec, newRec) {
    if (!oldRec) return { added: 0, changed: 0 };
    const known = new Set();
    for (const c of oldRec.composers) for (const p of c.pieces) known.add(p.tab_url);
    let added = 0;
    let changed = 0;
    for (const c of newRec.composers) {
        for (const p of c.pieces) {
            if (!known.has(p.tab_url)) { added++; continue; }
            const was = oldRec.sizes?.[oldRec.prefix + p.tab_url];
            const now = newRec.sizes?.[newRec.prefix + p.tab_url];
            if (was != null && now != null && was !== now) changed++;
        }
    }
    return { added, changed };
}

/**
 * Validate a ZIP and write it to the library folder as the Classical tab library, replacing any earlier one.
 * @param {Uint8Array} bytes
 * @returns {Promise<{counts: {composers:number, pieces:number}, added:number, changed:number, first:boolean}>}
 */
export async function installArchive(bytes) {
    const parsed = readCatalogFromZip(bytes);
    const old = await getCatalogRecord();
    const store = await libraryStore();
    if (!store) throw new ClasstabError("Couldn't store the archive: this device has no library folder.", 'store');
    let info;
    try {
        await store.write(ARCHIVE_PATH, bytes);
        info = await store.stat(ARCHIVE_PATH);
    } catch (e) {
        console.warn('[Classtab] The archive could not be written:', e);
        throw new ClasstabError("Couldn't store the archive in your library folder.", 'store');
    }
    const record = { ...parsed, updatedAt: updatedAtOf(info), bytes: bytes.byteLength };
    held = { store, version: info?.version, zip: bytes, record };
    const diff = diffCatalogs(old, record);
    changed();
    return { counts: record.counts, ...diff, first: !old };
}

/** Deletes the archive from the library folder. */
export async function removeArchive() {
    await (await libraryStore())?.delete(ARCHIVE_PATH);
    held = null;
    changed();
}

/** The bytes of one file in the archive (a tab or a MIDI), or null when the archive does not have it. */
export async function readArchiveEntry(fileName) {
    const found = await load();
    if (!found?.record) return null;
    const want = found.record.prefix + fileName;
    const out = fflate().unzipSync(found.zip, { filter: (f) => f.name === want });
    return out[want] || null;
}

/** Whether the installed archive still lists a piece (used after an update for "No longer in the archive"). */
export async function archiveHasPiece(tabFile) {
    const rec = await getCatalogRecord();
    return Boolean(rec && rec.sizes?.[rec.prefix + tabFile] != null);
}

/** The installed archive as a backup item (no bytes), or null: { id, name, size, addedAt }. */
export async function getArchiveBackupMeta() {
    const rec = await getCatalogRecord();
    if (!rec) return null;
    return { id: 'archive', name: 'Classical tab archive', size: rec.bytes || 0, addedAt: rec.updatedAt || 0 };
}

/** The raw ZIP bytes for a backup, or null. */
export async function getArchiveBytes() {
    return (await load())?.zip || null;
}
