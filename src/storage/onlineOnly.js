// storage/onlineOnly.js
// Online-only for the folder library (decided 2026-11-28, the same rule as the old library's "Keep all files on device" switch): with the switch
// off, a sync brings down every song's description and the files of pinned songs and songs in setlists; every other file stays in the cloud until
// it is opened. The baseline of the sync location is the one record of what is kept in the cloud only (treeSync.js CLOUD_ONLY), so a missing
// file is never taken for a removal. Nothing in a visible folder stands in for a cloud-only file. Pure with respect to the app: stores follow
// contract.js.
//   keepRule        what this device keeps. Recordings (audio and video), packs (.mpak), loose scores (.gp, .pdf, .txt and the other score
//                   files) and book PDFs can stay in the cloud. What the library list reads from them is kept in the device's cache instead
//                   (folderLibrary.js): a pack's summary, and a score's or book PDF's hash (the list matches scores to song.json by hash).
//                   Kept always: song.json, book.json, `_library/` records, any file up to KEEP_ALWAYS_BYTES; and every file of a pinned song,
//                   a song in a setlist, or a book one of them uses. SoundFonts (`_library/soundfonts/`) can stay in the cloud too, except the
//                   ones this device has selected (`keepPrefixes`)
//   planEviction    "Remove local copies": files here whose bytes are in the cloud at the same version as at the last sync, and that this device
//                   does not keep
//   applyEviction   removes those bytes here only (each removal checked against its version) and marks them cloud-only in the baseline
//   fetchCloudOnly  opening a cloud-only file: its bytes come down, are written here, and the baseline records them as here again
import { CLOUD_ONLY, syncSkipReason, isCloudOnlyVersion } from './treeSync.js';
import { NotFoundError } from './contract.js';
import { isFontFilePath } from './librarySettings.js';

export const KEEP_ALWAYS_BYTES = 64 << 10;
const LIBRARY_PREFIX = '_library/';
const MEDIA = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|aif|aiff|wma|alac|mp4|m4v|mov|webm|mkv)$/i;
export const isPackPath = (path) => /\.mpak$/i.test(path);
const SCORE = /\.(gp|gp3|gp4|gp5|gpx|musicxml|mxl|mscz|mid|pdf|txt|abc|atex)$/i;
/** Is this a file the list hashes (a loose score, or a book's PDF)? Its hash is cached so it can stay in the cloud. */
export const isHashedPath = (path) => SCORE.test(path);
/** May this file stay in the cloud only? Recordings, packs, loose scores and book PDFs. */
export const canBeCloudOnly = (path) => MEDIA.test(path) || isPackPath(path) || SCORE.test(path) || isFontFilePath(path);   // SoundFonts in `_library/soundfonts/` too

/**
 * What this device keeps. `keepRoots`: the folders of pinned songs and songs in setlists. `keepAll`: the switch is on (everything stays here).
 * A book folder is kept when a kept song is in the same album or folder, since its slices and album songs read their pages from the book's PDF.
 */
export function keepRule({ keepRoots = [], keepPrefixes = [], keepAll = false } = {}) {
    const roots = [...new Set(keepRoots.filter(Boolean))];
    const bookOwners = new Set(roots.map((r) => r.split('/').slice(0, -1).join('/')));   // the album (or Custom Music folder) of each kept song
    const keep = (path, size = 0) => {
        if (keepAll) return true;
        if (!canBeCloudOnly(path)) return true;
        if (keepPrefixes.some((p) => path.startsWith(p))) return true;   // single files this device keeps (the SoundFonts it has selected)
        if (isFontFilePath(path)) return (Number(size) || 0) <= KEEP_ALWAYS_BYTES;
        if (path.startsWith(LIBRARY_PREFIX) || /\.json$/i.test(path) || (Number(size) || 0) <= KEEP_ALWAYS_BYTES) return true;
        if (roots.some((r) => path.startsWith(`${r}/`))) return true;
        const b = path.indexOf('/Books/');
        if (b > 0) { const owner = path.slice(0, b); if (bookOwners.has(owner) || roots.some((r) => r.startsWith(`${owner}/Books/`))) return true; }
        return false;
    };
    // what the library caches from a cloud-only file (a pack's summary, a score's or book PDF's hash): a change in the cloud is reported so the cache is read again
    const cached = (path) => isPackPath(path) || isHashedPath(path);
    return { keep, keepAll, cached };
}

/**
 * Files whose local bytes can be removed: here at the version of the last sync, in the cloud at the version of the last sync, and not kept.
 * @param local, remote   raw listings (this device's bytes, the cloud)
 */
export function planEviction({ local = [], remote = [], baseline, onlineOnly }) {
    const R = new Map(remote.map((e) => [e.path, e]));
    const out = [];
    for (const l of local) {
        if (syncSkipReason(l.path) || l.cloudOnly || isCloudOnlyVersion(l.version)) continue;
        const b = baseline?.files?.[l.path];
        const r = R.get(l.path);
        if (!b || !r || b.l !== l.version || b.r !== r.version) continue;   // not known to be in the cloud as it is here
        if (onlineOnly.keep(l.path, l.size)) continue;
        out.push({ path: l.path, size: l.size || 0, version: l.version });
    }
    return out;
}

/** Removes the planned bytes here (checked by version) and marks each one cloud-only. Resolves { baseline, removed: [path], freed, failed: [{ path, reason }] }. */
export async function applyEviction(local, baseline, items) {
    const files = { ...(baseline?.files || {}) };
    const removed = [], failed = [];
    let freed = 0;
    for (const it of items) {
        try {
            // the mark goes in first: if the removal then fails, the file is still here and the next sync simply finds it (no deletion either way)
            files[it.path] = { ...files[it.path], l: CLOUD_ONLY, size: it.size };
            const ok = await local.delete(it.path, { ifVersion: it.version });
            if (ok === false) throw new Error('changed meanwhile');
            removed.push(it.path); freed += it.size;
        } catch (err) {
            files[it.path] = { ...files[it.path], l: it.version };   // still here as it was
            failed.push({ path: it.path, reason: err?.message || 'not removed' });
        }
    }
    return { baseline: { ...(baseline || {}), files }, removed, freed, failed };
}

/** Thrown when a cloud-only file cannot be brought down (offline, the location unreachable, or removed in the cloud). */
export class CloudOnlyError extends Error {
    constructor(message, { path = '', offline = false } = {}) { super(message); this.name = 'CloudOnlyError'; this.path = path; this.offline = offline; }
}

/**
 * Brings one cloud-only file down: read from the cloud, written here (create-only), and recorded in the baseline as here at those versions.
 * Resolves { bytes, baseline }. A file that is not cloud-only, or is gone from the cloud, rejects.
 */
export async function fetchCloudOnly({ local, remote, baseline, path }) {
    const b = baseline?.files?.[path];
    if (b?.l !== CLOUD_ONLY) throw new CloudOnlyError(`${path} is not kept in the cloud only`, { path });
    let bytes, rStat;
    try { rStat = await remote.stat(path); if (!rStat) throw new NotFoundError(path); bytes = await remote.read(path); } catch (err) {
        if (err instanceof NotFoundError || err?.name === 'NotFoundError') throw new CloudOnlyError('This file is no longer in your cloud library.', { path });
        throw new CloudOnlyError('This file is in your cloud library. Connect to the internet to open it.', { path, offline: true });
    }
    await local.write(path, bytes, { ifVersion: null });
    const lStat = await local.stat(path);
    const files = { ...(baseline.files || {}), [path]: { l: lStat.version, r: rStat.version, size: bytes.length } };
    return { bytes, baseline: { ...baseline, files } };
}
