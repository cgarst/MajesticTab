// folderLibraryPath.js
// Read-only identity by path for the folder-tree library (plan: song-folder-library-plan.md, wiring step 1). A song's id is its folder
// path and a tab is named by the sha256 of its score, its tab folder name or its file name. Everything here answers only when the
// folder library is on (folderLibrary.enabled: this device keeps a library) AND the id looks like a path; otherwise it returns null at once and the caller's old
// branch runs unchanged. Nothing here writes, migrates or opens a store. The library it reads is `window.majesticFolderLibrary`
// (installed by installFolderLibraryHook), or one passed in for tests.
import { syncFor as mergeSyncFor } from './storage/songFolderMerge.js';
import { hasBarTimeSyncs, resolveBarTimeSyncs } from './storage/barTimeSyncs.js';
import { coverUrlOf } from './folderLibraryMusicBrainz.js';
import { readEmbeddedSyncCache } from './storage/embeddedAudioCache.js';

/** A path id has a folder separator, is not absolute and carries no URL scheme. Today's ids (song_..., tab_..., pack ids) never do.
 *  Escape: an id that must stay an old record id although it holds a "/" is written with a scheme, for example `id:a/b`; folder names never contain a colon (it becomes `_`), so no path can look like that. */
export const isLibraryPath = (id) => typeof id === 'string' && id.includes('/') && !id.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(id);

export const getFolderLibrary = () => globalThis.majesticFolderLibrary || null;

/** The library when it is on and `id` is a path; null otherwise (the old branch must run). */
export function pathLibrary(id, lib = getFolderLibrary()) {
    try { return lib?.enabled && isLibraryPath(id) ? lib : null; } catch { return null; }
}

let activeId = null;
/** The id of the song the reader has open (set when a file loads). A path song never touches the recents or the old library records. */
export function setActiveLibraryId(id) { activeId = id || null; }
export const activePathSong = (lib = getFolderLibrary()) => pathLibrary(activeId, lib) !== null;
/** The path of the open song when it is a path song, else null. */
export const activePathId = (lib = getFolderLibrary()) => (pathLibrary(activeId, lib) ? activeId : null);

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
 * Resolves a song path (and optionally one tab) from the library's merged view. Null where this device keeps no library, for a non-path id or an unknown path.
 * @returns {{ path, view, score, scoreBytesRef, recordings, selected, syncFor }}
 *   syncFor(view, recordingId, scoreSha): the song's sync for that recording and score through stage 1's read-through, with `mappingStale`
 *   set when the mapping records another score (still used, never rewritten). A tab folder's mapping is `<Tab>/sync/<recording id>.json`, a
 *   loose score's or pack's is the song-level `sync/`; the merged view has already placed each, so this only looks it up.
 */
export function resolveByPath(path, tabRef = null, lib = getFolderLibrary()) {
    if (!pathLibrary(path, lib)) return null;
    const view = lib.getSong(path);
    if (!view) return null;
    if (view.kind === 'book') {   // a book is opened as one PDF (its own file, whole): `tabRef` is the PDF's path in the book folder, and the only PDF when none is named
        const pdfs = view.bookInfo?.pdfs || [];
        const pdf = pdfs.find((p) => p.rel === tabRef) || (!tabRef && pdfs.length === 1 ? pdfs[0] : null);
        return { path, view, score: pdf ? { sha256: null, format: 'pdf', label: pdf.label } : null, scoreBytesRef: pdf ? { kind: 'book-file', path: `${path}/${pdf.rel}`, format: 'pdf' } : null, recordings: [], selected: null, syncFor: () => null };
    }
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

/**
 * A File for the tab's score, for the existing loadFile; null when it cannot be had (a missing PDF, an unreadable pack, a score kept outside the pack). Reads only.
 * A score in a pack is read in place: the archive is opened through range reads and only that score's bytes are taken (never unpacked, no audio read). The file
 * carries no `mpakStandalone` or `mpakPackId`, so no temporary pack storage is made, and applyMpakExtras is not run: the pack's sync and recordings reach the player
 * through resolveByPath(...).syncFor (wiring step 3), not through the old per-key stores.
 */
export async function fileForPath(path, tabRef = null, lib = getFolderLibrary(), { unpack } = {}) {
    const r = resolveByPath(path, tabRef, lib);
    const ref = r?.scoreBytesRef;
    if (!ref?.path) return null;
    const isBook = r.view?.kind === 'book';   // a book opens as a plain PDF: no recents record, no writes, no song id
    if (!isBook) try { await lib.noteOpened?.(path); } catch { /* the base is then taken at the first write */ }   // the ifVersion base of this song's writes is the state when it opens
    let file;
    if (ref.kind === 'pack') {
        file = await packScoreFile(lib, ref, unpack);
        if (!file) return null;
    } else {
        if (typeof lib.readFile !== 'function') return null;
        let bytes;
        try { bytes = await lib.readFile(ref.path); } catch { return null; }
        if (!bytes) return null;
        file = new File([bytes], baseName(ref.path));
    }
    const v = r.view;
    if (!isBook && hasBarTimeSyncs(v)) {
        await resolveBarTimeSyncs(v, async (scoreSha, sc) => {
            if (scoreSha === r.score?.sha256) return new Uint8Array(await file.arrayBuffer());
            if (!sc) return null;
            const otherRef = bytesRef(v, sc);
            if (!otherRef?.path) return null;
            if (otherRef.kind === 'pack') {
                const f = await packScoreFile(lib, otherRef, unpack);
                return f ? new Uint8Array(await f.arrayBuffer()) : null;
            }
            return typeof lib.readFile === 'function' ? await lib.readFile(otherRef.path).catch(() => null) : null;
        });
    }
    // a text or PDF tab's synth MIDI kept beside it in the folder (see songFolderMerge)
    if (!isBook && v.synthMidi && ['txt', 'pdf'].includes(r.score?.format)) {
        try { const midi = await lib.readFile(`${path}/${v.synthMidi}`); if (midi) { file.synthMidiBytes = midi; file.synthMidiName = baseName(v.synthMidi); } } catch { /* plays with the app's synth */ }
    }
    Object.assign(file, {
        songTitle: isBook ? (v.bookInfo?.title || v.title) : v.title, librarySongTitle: isBook ? (v.bookInfo?.title || v.title) : v.title, artist: v.artist || '', album: v.album || '',
        coverUrl: isBook ? null : (coverUrlOf(v.ids) || null),
        tabId: r.score?.sha256 ?? null, tabName: file.name, librarySongId: isBook ? null : path, libraryBook: isBook,
        videoLinks: isBook ? null : (r.score?.meta?.videoLinks || null),
        editableText: !isBook && typeof r.score?.sha256 === 'string' && r.score.sha256.startsWith('file:'),   // a loose text tab is edited in place (lib.saveTextTab)
        startPage: ref.startPage ?? file.startPage ?? null, endPage: ref.endPage ?? file.endPage ?? null,
    });
    return file;
}

/** The bytes of a song's score when they are on this device, else null: nothing is downloaded and the song does not count as opened. */
export async function scoreBytesOnDevice(path, tabRef, lib = getFolderLibrary()) {
    const ref = resolveByPath(path, tabRef, lib)?.scoreBytesRef;
    const local = ref?.path ? lib.localStore?.() : null;
    if (!local || !(await local.stat(ref.path))) return null;
    const data = ref.kind === 'pack' ? await (await packScoreFile(lib, ref))?.arrayBuffer() : await local.read(ref.path);
    return data ? new Uint8Array(data) : null;
}

async function packScoreFile(lib, ref, unpack) {
    try {
        const source = typeof lib.fileSource === 'function' ? await lib.fileSource(ref.path) : null;
        if (!source) return null;
        const open = unpack || (await import('./mpak.js')).unpackMpak;
        const u = await open(source);
        const hit = [{ score: u.score, file: u.tabFile }, ...(u.otherScores || [])].find((x) => x.score.id === ref.packScoreId);
        return hit?.file || null;   // the merged view chose the score; a pack whose chosen score cannot be shown does not fall back to another
    } catch { return null; }
}

/** The library row's media tags from the merged view (same four flags as songLibraryTags.mediaTags). */
export function tagsFromView(view, embeddedSync = readEmbeddedSyncCache()) {
    const recs = view.recordings || [];
    const stems = recs.some((r) => r.stems);
    return {
        hasAudioFile: recs.some((r) => !r.stems && r.sources.some((s) => s.type === 'file')),
        hasYouTube: recs.some((r) => r.sources.some((s) => s.type === 'youtube')),
        hasStems: stems,
        mapped: Boolean(view.defaultTab) && (
            recs.some((r) => r.syncs.some((s) => s.score === view.defaultTab))
            || embeddedSync?.[view.defaultTab] === 1
        ),
    };
}

/**
 * The scores of a path song for the Song menu's score list (read only, from the merged view's `scores`, so a pack song's other scores are there too):
 * `[{ id (the score's sha256, what openLibraryTab takes as a tab), name, startPage, endPage }]`, in the view's order. Null where this device keeps no library, for a
 * non-path id or an unknown song. A score with no sha256 yet (hash pending) is left out: it cannot be opened by id.
 */
export function pathScoreTabs(path, lib = getFolderLibrary()) {
    if (!pathLibrary(path, lib)) return null;
    const view = lib.getSong(path);
    if (!view) return null;
    const kind = (f) => (f === 'pdf' ? 'PDF' : f === 'txt' ? 'Text' : 'Score');
    return (view.scores || []).filter((s) => s.sha256).map((s) => {
        const src = s.sources[0] || {};
        const file = src.path ? baseName(src.path).replace(/\.[^.]+$/, '') : '';
        return {
            id: s.sha256, name: s.label || s.folder || file || kind(s.format),
            startPage: s.bookRange?.startPage ?? null, endPage: s.bookRange?.endPage ?? null,
        };
    });
}
