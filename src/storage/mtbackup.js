// storage/mtbackup.js
// The .mtbackup file: one ZIP of the folder library.
//
//   backup.json                  format, version 4, exported time, summary, the profile document, and the list of what
//                                is in the archive (soundfonts, classtab, tree)
//   tree/<path>                  the library's own files, as they are
//   soundfonts/<name>            SoundFont files
//   classtab/<name>              Classtab archives, untouched
//
// Backups from before the folder library (one JSON document, or a ZIP of packs at version 3) are refused.
// backup.json still carries an empty `library` document and `packs` list: v1.2.11 and v1.2.12 require them.
import { zipParts, readDirectory, readEntry, entryStream, MpakError, LIMITS } from '../mpak/core/index.js';
import { chunksOf } from './streamFiles.js';
import { PROFILE_FORMAT } from './libraryDocs.js';

export const BACKUP_FORMAT = 'majestictab_backup';
export const BACKUP_VERSION = 4;
export const OLD_BACKUP_MESSAGE = 'This backup was made by an older version of MajesticTab and cannot be restored.';
export const BACKUP_HEADER = 'backup.json';
export const BACKUP_MEDIA_TYPE = 'application/zip';
// A library can hold thousands of songs, far past what one pack may; the ratio limit guards bombs inside packs, not the header
const BACKUP_LIMITS = { ...LIMITS, maxEntries: 500000, maxRatio: 100000, maxDirectory: 256 << 20 };
const CHUNK = 1 << 20;
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const safeName = (s, fallback) => (String(s || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 120) || fallback);

/** A ByteSource over a Blob (or File). */
// `blob` lets a writer hand a range on as a slice of the Blob, so the bytes never pass through the page's memory
export const blobSource = (blob) => ({ size: blob.size, blob, read: async (start, end) => new Uint8Array(await blob.slice(start, Math.min(end, blob.size)).arrayBuffer()) });

const asData = (data) => {
    if (data instanceof Uint8Array) return data;
    if (data && typeof data.size === 'number' && typeof data.slice === 'function') return { source: blobSource(data), start: 0, end: data.size };
    throw new TypeError('A backup entry is bytes or a Blob');
};

/**
 * Builds the archive.
 * @param {object} input
 * @param {object} input.libraryDoc   an empty library.json document (see the file header)
 * @param {object} input.profileDoc   the profile.json document
 * @param {Array<{id: string, name: string, size?: number, addedAt?: number, data: Uint8Array|Blob}>} input.soundFonts
 * @param {Array<{id: string, name: string, data: Uint8Array|Blob}>} input.classtab
 * @param {{device?: string, files: Array<{path: string, size?: number, sha256: string, data: Uint8Array|Blob}>}} input.tree
 * @returns {Promise<Blob>}
 */
export async function writeBackup({ libraryDoc, profileDoc, soundFonts = [], classtab = [], tree = null, appVersion = '', now = Date.now() }) {
    const used = new Set();
    const unique = (path) => { let p = path, n = 2; while (used.has(p.toLowerCase())) p = path.replace(/(\.[^./]*)?$/, `-${n++}$1`); used.add(p.toLowerCase()); return p; };
    const body = [];
    const listing = { soundFonts: [], classtab: [] };
    for (const f of soundFonts) {
        const path = unique(`soundfonts/${safeName(f.name, 'soundfont.sf2')}`);
        body.push({ name: path, data: asData(f.data), store: true });
        listing.soundFonts.push({ id: f.id, name: f.name, path, size: f.data.size ?? f.data.length, addedAt: f.addedAt ?? null });
    }
    for (const c of classtab) {
        const path = unique(`classtab/${safeName(c.name, `${c.id}.zip`)}`);
        body.push({ name: path, data: asData(c.data), store: true });
        listing.classtab.push({ id: c.id, name: c.name, path, size: c.data.size ?? c.data.length });
    }
    const treeList = [];
    for (const f of tree?.files || []) {
        const archive = unique(`tree/${f.path}`);
        body.push({ name: archive, data: asData(f.data), store: true });
        treeList.push({ path: f.path, archive, size: f.size ?? f.data.size ?? f.data.length, sha256: f.sha256 });
    }
    const header = {
        app: 'MajesticTab', format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt: new Date(now).toISOString(), appVersion,
        summary: {
            songs: 0, setlists: 0, recents: 0, packs: 0, soundFonts: listing.soundFonts.length, classtab: listing.classtab.length,
            bytes: [...listing.soundFonts, ...listing.classtab, ...treeList].reduce((n, e) => n + (e.size || 0), 0),
            treeFiles: treeList.length,
        },
        library: libraryDoc, profile: profileDoc, packs: [], ...listing,
        tree: treeList, treeDevice: tree?.device || null,
    };
    const { parts } = await zipParts([{ name: BACKUP_HEADER, data: enc.encode(JSON.stringify(header)) }, ...body]);
    const chunks = [];
    for (const part of parts) {
        if (part instanceof Uint8Array) chunks.push(part);
        // A Blob goes in as a slice of it: reading its bytes into chunks held the whole library in memory
        // twice (once as chunks, once in the Blob made from them), and the webview was killed on a library of a few GB
        else if (part.source.blob) chunks.push(part.source.blob.slice(part.start, part.end));
        else for (let at = part.start; at < part.end; at += CHUNK) chunks.push(await part.source.read(at, Math.min(part.end, at + CHUNK)));
    }
    return new Blob(chunks, { type: BACKUP_MEDIA_TYPE });
}

/** The listing of a backup, before any file of it is read: errors a reader must refuse, as MpakError. */
export function checkBackupHeader(header) {
    if (!header || header.format !== BACKUP_FORMAT) throw new MpakError('This is not a MajesticTab backup');
    if (typeof header.version !== 'number' || header.version < BACKUP_VERSION) throw new MpakError(OLD_BACKUP_MESSAGE);
    if (header.version > BACKUP_VERSION) throw new MpakError(`This backup is from a newer version of MajesticTab (format ${header.version}). Update the app to restore it.`);
    // v1.2.11 and v1.2.12 could write version 4 before the library was converted: its songs are packs, not folders
    if (header.packs?.length && !(header.tree || []).some((e) => !String(e?.path).startsWith('_library/'))) throw new MpakError(OLD_BACKUP_MESSAGE);
    if (header.profile && header.profile.format !== PROFILE_FORMAT) throw new MpakError('The backup profile is not readable');
    return header;
}

/** True for the first bytes of a backup that is one JSON document, plain or gzipped (before v1.2.11). */
function isOldDocument(head) {
    if (head[0] === 0x1f && head[1] === 0x8b) return true;
    let i = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
    while (i < head.length && [0x20, 0x0a, 0x0d, 0x09].includes(head[i])) i++;
    return head[i] === 0x7b;
}

/**
 * Opens a backup from a ByteSource.
 * Returns { header, soundFonts, classtab, tree, read(entry), readTree(entry), chunks(entry), has(path), missing }.
 * Entries the header names but the archive lacks are listed in `missing`, so a damaged file restores what it can and
 * says what it could not.
 */
export async function openBackup(source) {
    if (isOldDocument(await source.read(0, Math.min(16, source.size)))) throw new MpakError(OLD_BACKUP_MESSAGE);
    const entries = await readDirectory(source, BACKUP_LIMITS);
    const byName = new Map(entries.map((e) => [e.name, e]));
    const head = byName.get(BACKUP_HEADER);
    if (!head) throw new MpakError('This is not a MajesticTab backup (no backup.json)');
    let header;
    try { header = JSON.parse(dec.decode(await readEntry(source, head, { limits: BACKUP_LIMITS }))); } catch (e) { throw new MpakError(`backup.json is not readable: ${e.message}`); }
    checkBackupHeader(header);

    const listed = [...(header.soundFonts || []), ...(header.classtab || [])];
    const treeListed = Array.isArray(header.tree) ? header.tree.filter((e) => e && typeof e.path === 'string' && typeof e.archive === 'string') : [];
    const missing = [...listed.map((e) => e.path), ...treeListed.map((e) => e.archive)].filter((p) => !byName.has(p));
    const need = (path) => { const e = byName.get(path); if (!e) throw new MpakError(`The backup is missing ${path}`); return e; };
    const readWhole = (e) => readEntry(source, e, { limits: BACKUP_LIMITS });
    return {
        header, missing,
        soundFonts: (header.soundFonts || []).filter((p) => byName.has(p.path)),
        classtab: (header.classtab || []).filter((p) => byName.has(p.path)),
        /** The folder library's files in the backup: [{ path, archive, size, sha256 }]. */
        tree: treeListed.filter((e) => byName.has(e.archive)),
        /** One tree file's bytes (a Stored entry is read by range, not decompressed). */
        readTree: (entry) => readWhole(need(entry.archive)),
        has: (path) => byName.has(path),
        /** One entry as an async iterable of pieces (never held whole); its size and CRC-32 are checked when the iteration ends, and a mismatch throws there. */
        chunks: (entry) => chunksOf(entryStream(source, need(entry.archive ?? entry.path), { limits: BACKUP_LIMITS })),
        read: (entry) => readWhole(need(entry.path)),
    };
}
