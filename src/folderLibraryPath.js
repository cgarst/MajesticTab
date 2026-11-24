// folderLibraryPath.js
// Read-only identity by path for the folder-tree library (plan: song-folder-library-plan.md, wiring step 1). A song's id is its folder
// path and a tab is named by the sha256 of its score, its tab folder name or its file name. Everything here answers only when the
// device-local flag is on (folderLibrary.enabled) AND the id looks like a path; otherwise it returns null at once and the caller's old
// branch runs unchanged. Nothing here writes, migrates or opens a store. The library it reads is `window.majesticFolderLibrary`
// (installed by installFolderLibraryHook with the flag on), or one passed in for tests.
import { syncFor as mergeSyncFor } from './storage/songFolderMerge.js';

/** A path id has a folder separator, is not absolute and carries no URL scheme. Today's ids (song_..., tab_..., pack ids) never do.
 *  Escape: an id that must stay an old record id although it holds a "/" is written with a scheme, for example `id:a/b`; folder names never contain a colon (it becomes `_`), so no path can look like that. */
export const isLibraryPath = (id) => typeof id === 'string' && id.includes('/') && !id.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(id);

export const getFolderLibrary = () => globalThis.majesticFolderLibrary || null;

/** The library when the flag is on and `id` is a path; null otherwise (the old branch must run). */
export function pathLibrary(id, lib = getFolderLibrary()) {
    try { return lib?.enabled && isLibraryPath(id) ? lib : null; } catch { return null; }
}

const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

function pickScore(view, tabRef) {
    const scores = view.scores || [];
    if (tabRef == null || tabRef === '') return scores.find((s) => s.sha256 === view.defaultTab) || scores[0] || null;
    return scores.find((s) => s.sha256 === tabRef)
        || scores.find((s) => s.folder === tabRef)
        || scores.find((s) => s.sources.some((x) => x.path === tabRef || (x.path && baseName(x.path) === tabRef)))
        || null;
}

/** Where a score's bytes are: a file the store can read, a pack (not read here), or a book PDF with its page range. Paths are full store paths. */
function bytesRef(view, score) {
    const full = (rel) => `${view.path}/${rel}`;
    const src = score.sources.find((s) => s.kind === 'tab-folder') || score.sources.find((s) => s.kind === 'loose');
    if (src) return { kind: src.kind, path: full(src.path), format: score.format };
    const book = score.sources.find((s) => s.kind === 'book');
    if (book) return { kind: 'book', path: book.pdf ? `${book.book}/${book.pdf}` : null, format: 'pdf', startPage: score.bookRange?.startPage ?? null, endPage: score.bookRange?.endPage ?? null };
    const pack = score.sources.find((s) => s.kind === 'pack');
    if (pack) return { kind: 'pack', path: full(pack.pack), packScoreId: pack.packScoreId, format: score.format };
    return null;
}

/**
 * Resolves a song path (and optionally one tab) from the library's merged view. Null with the flag off, for a non-path id or an unknown path.
 * @returns {{ path, view, score, scoreBytesRef, recordings, selected, syncFor }}
 *   syncFor(view, recordingId, scoreSha): the song's sync for that recording and score through stage 1's read-through, with `mappingStale`
 *   set when the mapping records another score (still used, never rewritten). A tab folder's mapping is `<Tab>/sync/<recording id>.json`, a
 *   loose score's or pack's is the song-level `sync/`; the merged view has already placed each, so this only looks it up.
 */
export function resolveByPath(path, tabRef = null, lib = getFolderLibrary()) {
    if (!pathLibrary(path, lib)) return null;
    const view = lib.getSong(path);
    if (!view) return null;
    const score = pickScore(view, tabRef);
    return {
        path, view, score,
        scoreBytesRef: score ? bytesRef(view, score) : null,
        recordings: view.recordings, selected: view.selected,
        syncFor(v = view, recordingId, scoreSha) {
            const e = mergeSyncFor(v, recordingId, scoreSha);
            return e ? { ...e, mappingStale: e.stale === true } : null;
        },
    };
}

/** A File for the tab's score, for the existing loadFile; null when it cannot be had (a pack, a missing PDF, a read failure). Reads only. */
export async function fileForPath(path, tabRef = null, lib = getFolderLibrary()) {
    const r = resolveByPath(path, tabRef, lib);
    const ref = r?.scoreBytesRef;
    if (!ref?.path || ref.kind === 'pack' || typeof lib.readFile !== 'function') return null;
    let bytes;
    try { bytes = await lib.readFile(ref.path); } catch { return null; }
    if (!bytes) return null;
    const file = new File([bytes], baseName(ref.path));
    const v = r.view;
    Object.assign(file, {
        songTitle: v.title, librarySongTitle: v.title, artist: v.artist || '', album: v.album || '',
        tabId: r.score.sha256, tabName: file.name, librarySongId: path,
        startPage: ref.startPage ?? null, endPage: ref.endPage ?? null,
    });
    return file;
}

/** The library row's media tags from the merged view (same four flags as songLibraryTags.mediaTags). */
export function tagsFromView(view) {
    const recs = view.recordings || [];
    const stems = recs.some((r) => r.stems);
    return {
        hasAudioFile: recs.some((r) => !r.stems && r.sources.some((s) => s.type === 'file')),
        hasYouTube: recs.some((r) => r.sources.some((s) => s.type === 'youtube')),
        hasStems: stems,
        mapped: recs.some((r) => r.syncs.length > 0),
    };
}
