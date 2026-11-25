// storage/mtbackup.js
// The .mtbackup file: one ZIP that holds a whole library, built from the same parts as a sync store.
//
//   backup.json                  format, version 3, exported time, summary, the library and profile documents, and the
//                                list of what is in the archive (packs, soundfonts, classtab)
//   packs/<packId>.mpak          each song as a real .mpak, stored as it is (it is compressed inside)
//   soundfonts/<name>            SoundFont files
//   classtab/<name>              Classtab archives, untouched
//
// So any song in a backup can be opened by any mpak tool, and a restore reads one pack at a time. A pack inside the backup is
// read in place (a range of the file), not extracted.
//
// Older .mtbackup files are one JSON document (versions 1 and 2). backupKind() tells the two apart by the first bytes.
import { zipParts, readDirectory, readEntry, entryStream, bytesSource, MpakError, LIMITS } from '../mpak/core/index.js';
import { chunksOf } from './streamFiles.js';
import { LIBRARY_FORMAT, PROFILE_FORMAT } from './libraryDocs.js';

export const BACKUP_FORMAT = 'majestictab_backup';
export const BACKUP_VERSION = 3;
/** A backup that also carries the folder library's files (`tree`) is written as version 4, so an app that does not know the field refuses it ("newer version") instead of restoring without it. */
export const BACKUP_TREE_VERSION = 4;
export const BACKUP_HEADER = 'backup.json';
export const BACKUP_MEDIA_TYPE = 'application/zip';
// A library can hold thousands of songs, far past what one pack may; the ratio limit guards bombs inside packs, not the header
const BACKUP_LIMITS = { ...LIMITS, maxEntries: 500000, maxRatio: 100000, maxDirectory: 256 << 20 };
const CHUNK = 1 << 20;
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const safeName = (s, fallback) => (String(s || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 120) || fallback);

/** 'zip' for the new format, 'json' for the older single-document one, null when it is neither. Takes the first bytes. */
export function backupKind(head) {
    if (head[0] === 0x50 && head[1] === 0x4b) return 'zip';
    let i = 0;
    if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) i = 3;
    while (i < head.length && (head[i] === 0x20 || head[i] === 0x0a || head[i] === 0x0d || head[i] === 0x09)) i++;
    return head[i] === 0x7b ? 'json' : null;
}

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
 * @param {object} input.library      library records ({songs, recents, setlists}) as the app holds them
 * @param {object} input.libraryDoc   the library.json document for those records
 * @param {object} input.profileDoc   the profile.json document
 * @param {Array<{packId: string, songId?: string, data: Uint8Array|Blob}>} input.packs
 * @param {Array<{id: string, name: string, size?: number, addedAt?: number, data: Uint8Array|Blob}>} input.soundFonts
 * @param {Array<{id: string, name: string, data: Uint8Array|Blob}>} input.classtab
 * @returns {Promise<Blob>}
 */
export async function writeBackup({ libraryDoc, profileDoc, packs = [], soundFonts = [], classtab = [], tree = null, appVersion = '', now = Date.now() }) {
    const used = new Set();
    const unique = (path) => { let p = path, n = 2; while (used.has(p.toLowerCase())) p = path.replace(/(\.[^./]*)?$/, `-${n++}$1`); used.add(p.toLowerCase()); return p; };
    const body = [];
    const listing = { packs: [], soundFonts: [], classtab: [] };
    for (const p of packs) {
        const path = unique(`packs/${safeName(p.packId, 'pack')}.mpak`);
        body.push({ name: path, data: asData(p.data), store: true });
        listing.packs.push({ packId: p.packId, ...(p.songId ? { songId: p.songId } : {}), path, size: p.data.size ?? p.data.length });
    }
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
    // The folder library's files: `tree` is { device, files: [{ path, size, sha256, data }] }. Without it nothing below changes: the header, the version and the archive are exactly as before.
    const treeList = [];
    if (tree) {
        for (const f of tree.files || []) {
            const archive = unique(`tree/${f.path}`);
            body.push({ name: archive, data: asData(f.data), store: true });
            treeList.push({ path: f.path, archive, size: f.size ?? f.data.size ?? f.data.length, sha256: f.sha256 });
        }
    }
    const header = {
        app: 'MajesticTab', format: BACKUP_FORMAT, version: tree ? BACKUP_TREE_VERSION : BACKUP_VERSION, exportedAt: new Date(now).toISOString(), appVersion,
        summary: {
            songs: libraryDoc.songs.length, setlists: libraryDoc.setlists.length, recents: libraryDoc.recents.length,
            packs: listing.packs.length, soundFonts: listing.soundFonts.length, classtab: listing.classtab.length,
            bytes: [...listing.packs, ...listing.soundFonts, ...listing.classtab, ...treeList].reduce((n, e) => n + (e.size || 0), 0),
            ...(tree ? { treeFiles: treeList.length } : {}),
        },
        library: libraryDoc, profile: profileDoc, ...listing,
        ...(tree ? { tree: treeList, treeDevice: tree.device || null } : {}),
    };
    const { parts } = await zipParts([{ name: BACKUP_HEADER, data: enc.encode(JSON.stringify(header)) }, ...body]);
    const chunks = [];
    for (const part of parts) {
        if (part instanceof Uint8Array) chunks.push(part);
        // A pack that is a Blob goes in as a slice of it: reading its bytes into chunks held the whole library in memory
        // twice (once as chunks, once in the Blob made from them), and the webview was killed on a library of a few GB
        else if (part.source.blob) chunks.push(part.source.blob.slice(part.start, part.end));
        else for (let at = part.start; at < part.end; at += CHUNK) chunks.push(await part.source.read(at, Math.min(part.end, at + CHUNK)));
    }
    return new Blob(chunks, { type: BACKUP_MEDIA_TYPE });
}

/** The listing of a backup without reading any pack: errors a reader must refuse, as MpakError. */
export function checkBackupHeader(header) {
    if (!header || header.format !== BACKUP_FORMAT) throw new MpakError('This is not a MajesticTab backup');
    if (typeof header.version !== 'number' || header.version < 3) throw new MpakError('This backup is in the older format');
    if (header.version > BACKUP_TREE_VERSION) throw new MpakError(`This backup is from a newer version of MajesticTab (format ${header.version}). Update the app to restore it.`);
    if (header.library?.format !== LIBRARY_FORMAT) throw new MpakError('The backup has no library');
    if (header.profile && header.profile.format !== PROFILE_FORMAT) throw new MpakError('The backup profile is not readable');
    return header;
}

/**
 * Opens a backup from a ByteSource.
 * Returns { header, packs, soundFonts, classtab, packSource(entry), read(entry), has(path) }, where each list holds the
 * header's entries. `packSource` gives a ByteSource over one pack, read in place when the pack is Stored (it always is when
 * this app wrote it). `read` reads one soundfont or classtab entry whole. Entries the header names but the archive lacks are
 * listed in `missing`, so a damaged file restores what it can and says what it could not.
 */
export async function openBackup(source) {
    const entries = await readDirectory(source, BACKUP_LIMITS);
    const byName = new Map(entries.map((e) => [e.name, e]));
    const head = byName.get(BACKUP_HEADER);
    if (!head) throw new MpakError('This is not a MajesticTab backup (no backup.json)');
    let header;
    try { header = JSON.parse(dec.decode(await readEntry(source, head, { limits: BACKUP_LIMITS }))); } catch (e) { throw new MpakError(`backup.json is not readable: ${e.message}`); }
    checkBackupHeader(header);

    const listed = [...(header.packs || []), ...(header.soundFonts || []), ...(header.classtab || [])];
    const treeListed = Array.isArray(header.tree) ? header.tree.filter((e) => e && typeof e.path === 'string' && typeof e.archive === 'string') : [];
    const missing = [...listed.map((e) => e.path), ...treeListed.map((e) => e.archive)].filter((p) => !byName.has(p));
    const need = (path) => { const e = byName.get(path); if (!e) throw new MpakError(`The backup is missing ${path}`); return e; };
    const readWhole = (e) => readEntry(source, e, { limits: BACKUP_LIMITS });
    return {
        header, missing,
        packs: (header.packs || []).filter((p) => byName.has(p.path)),
        soundFonts: (header.soundFonts || []).filter((p) => byName.has(p.path)),
        classtab: (header.classtab || []).filter((p) => byName.has(p.path)),
        /** The folder library's files in the backup: [{ path, archive, size, sha256 }] (empty for a backup without a tree). */
        tree: treeListed.filter((e) => byName.has(e.archive)),
        /** One tree file's bytes (a Stored entry is read by range, not decompressed). */
        readTree: (entry) => readWhole(need(entry.archive)),
        has: (path) => byName.has(path),
        /** One entry as an async iterable of pieces (never held whole); its size and CRC-32 are checked when the iteration ends, and a mismatch throws there. */
        chunks: (entry) => chunksOf(entryStream(source, need(entry.archive ?? entry.path), { limits: BACKUP_LIMITS })),
        read: (entry) => readWhole(need(entry.path)),
        packSource: async (entry) => {
            const e = need(entry.path);
            if (e.method !== 0) return bytesSource(await readWhole(e));
            return { size: e.usize, read: (start, end) => source.read(e.dataStart + start, e.dataStart + Math.min(end, e.usize)) };
        },
    };
}

/**
 * Checks a finished backup file against what was meant to be written, without reading any pack: the format is the flag-off version 3 (no tree), the archive has exactly
 * one entry for the header and one for each pack, SoundFont and Classical archive it lists, each entry has the size the header gives, the sizes add up to the summary's bytes,
 * and the counts equal `expected` ({ songs, packs, soundFonts } as the backup run reported them). A pack is read later, with its CRC-32, when something uses the backup.
 * Resolves { ok, problems: [string], entries, bytes, header }; never throws for a damaged file (that is a problem).
 */
export async function verifyBackupArchive(source, expected = {}) {
    const problems = [];
    let entries = [], header = null;
    try {
        entries = await readDirectory(source, BACKUP_LIMITS);
        const head = entries.find((e) => e.name === BACKUP_HEADER);
        if (!head) throw new MpakError('there is no backup.json in the file');
        header = checkBackupHeader(JSON.parse(dec.decode(await readEntry(source, head, { limits: BACKUP_LIMITS }))));
    } catch (err) {
        return { ok: false, problems: [`The file does not open as a backup: ${err.message}`], entries: entries.length, bytes: 0, header: null };
    }
    const byName = new Map(entries.map((e) => [e.name, e]));
    if (header.version !== BACKUP_VERSION) problems.push(`the backup is format ${header.version}, not the old library's format ${BACKUP_VERSION}`);
    const listed = [...(header.packs || []), ...(header.soundFonts || []), ...(header.classtab || [])];
    let bytes = 0;
    for (const e of listed) {
        const hit = byName.get(e.path);
        if (!hit) { problems.push(`${e.path} is missing from the file`); continue; }
        if (typeof e.size === 'number' && hit.usize !== e.size) problems.push(`${e.path} is ${hit.usize} bytes in the file but ${e.size} in the list`);
        bytes += hit.usize;
    }
    if (entries.length !== listed.length + 1) problems.push(`the file has ${entries.length} entries, the list names ${listed.length + 1}`);
    const s = header.summary || {};
    if (s.bytes !== undefined && s.bytes !== bytes) problems.push(`the sizes add up to ${bytes} bytes, the summary says ${s.bytes}`);
    for (const [key, have] of [['songs', header.library?.songs?.length], ['packs', (header.packs || []).length], ['soundFonts', (header.soundFonts || []).length]]) {
        if (expected[key] !== undefined && expected[key] !== have) problems.push(`the file holds ${have} ${key}, the backup run made ${expected[key]}`);
    }
    if (expected.size !== undefined && source.size !== expected.size) problems.push(`the file is ${source.size} bytes, the backup was ${expected.size}`);
    return { ok: problems.length === 0, problems, entries: entries.length, bytes, header };
}
