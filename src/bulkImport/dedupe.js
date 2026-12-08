// bulkImport/dedupe.js
// What Bulk import already knows of a file: its exact bytes anywhere in the library (not offered again), or an older version
// of it on the song it is paired with (same file name, other bytes: offered as a replacement). A pack is known by its file
// name and size, so one kept in the cloud only is not downloaded to be compared. Pure, over what the library has read.
import { cleanLayoutName, foldName } from '../storage/layoutNames.js';

const HEX = /^[0-9a-f]{64}$/;
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
/** The sha256 of a score's bytes: its id, or for a loose text tab (whose id is its name) the hash kept beside it. */
const bytesHash = (s) => (HEX.test(s.sha256 || '') ? s.sha256 : HEX.test(s.hash || '') ? s.hash : null);

/** sha256 -> the first view (song or book) that holds those bytes. */
export function libraryHashes(views) {
    const held = new Map();
    const add = (hash, view) => { if (hash && !held.has(hash)) held.set(hash, view); };
    for (const v of views || []) {
        if (v.kind === 'book') for (const pdf of v.bookInfo?.pdfs || []) add(pdf.sha256, v);
        else for (const s of v.scores || []) add(bytesHash(s), v);
    }
    return held;
}

const packKey = (name, size) => `${foldName(cleanLayoutName(name, { kind: 'file', fallback: 'Song.mpak' }))}|${size}`;

/** The packs of the library's file table (path -> { size }), online-only ones included, by file name and size. */
export function libraryPacks(table) {
    const packs = new Map();
    for (const [path, entry] of Object.entries(table || {})) {
        if (/\.mpak$/i.test(path) && entry?.size) packs.set(packKey(baseName(path), entry.size), path.slice(0, path.lastIndexOf('/')));
    }
    return packs;
}

/** The song folder holding a pack of this name and size, or null. */
export const packFolderOf = (packs, name, size) => packs.get(packKey(name, size)) ?? null;

/** The pack of a song folder that a pack file is a changed version of (same name, another size): { path, rel, pack: true } or null. */
export function changedPack(table, songPath, name, size) {
    if (!size) return null;
    const want = foldName(cleanLayoutName(name, { kind: 'file', fallback: 'Song.mpak' }));
    for (const [path, entry] of Object.entries(table || {})) {
        const rel = path.slice(songPath.length + 1);
        if (path.startsWith(`${songPath}/`) && !rel.includes('/') && foldName(rel) === want && entry?.size && entry.size !== size) return { path: songPath, rel, pack: true };
    }
    return null;
}

/** What a song holds of a pack's recordings, as packAdds asks it: the same audio by sha256, else by size, and its sync. */
export function songHolds(view) {
    const recordings = view?.recordings || [];
    const sameAudio = (a, b) => (a.sha256 && b.sha256 ? a.sha256 === b.sha256 : Boolean(a.size) && a.size === b.size);
    return {
        isSameFile: async (src) => recordings.find((r) => r.sources.some((s) => s.type === 'file' && sameAudio(s, src)))?.id ?? null,
        hasSync: (_rec, media) => recordings.some((r) => r.syncs.length > 0 && (media.kind === 'youtube'
            ? r.sources.some((s) => s.type === 'youtube' && s.videoId === media.videoId)
            : r.id === media.audioId || r.alternateSyncOf === media.audioId)),
    };
}

/**
 * The tab of a song that a file is a changed version of: a file of its own in the song folder (not inside a pack or a book),
 * named as the file is or labelled with its name, with other bytes. Returns { path, rel } or null.
 */
export function changedTab(view, fileName, hash) {
    if (!view || !hash) return null;
    const asFile = foldName(cleanLayoutName(fileName, { kind: 'file', fallback: 'Score' }));
    const asLabel = foldName(fileName);
    const own = (view.scores || []).filter((s) => s.sources?.length === 1 && ['loose', 'tab-folder'].includes(s.sources[0].kind) && bytesHash(s) && bytesHash(s) !== hash);
    const hit = own.find((s) => foldName(baseName(s.sources[0].path)) === asFile) || own.find((s) => s.label && foldName(s.label) === asLabel);
    return hit ? { path: view.path, rel: hit.sources[0].path } : null;
}
