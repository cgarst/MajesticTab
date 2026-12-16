// storage/songFolderReconcile.js
// Layout constants and file classification shared by the folder library helpers (the reconcile walk itself lives in
// build/tauri/library-read/src/reconcile.rs).

/** The plan's table of scores ("Files that are not mapped"), plus the spec's text scores. Decided 2026-11-24: every .txt in a song folder is a tab (a stray notes.txt too). */
export const SCORE_EXTENSIONS = Object.freeze(['gp', 'gp3', 'gp4', 'gp5', 'gpx', 'musicxml', 'mxl', 'mscz', 'mid', 'pdf', 'txt', 'abc', 'atex']);
export const AUDIO_EXTENSIONS = Object.freeze(['flac', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav']);
/** Top-level names that are not artists (layout 2.6). The old structure's names stay reserved until stage 6 finishes. */
export const RESERVED_TOP_LEVEL = Object.freeze(['_library', 'soundfonts', 'classtab', 'profile.json', 'packs', 'library.json', 'blobs', 'manifests', 'tombstones.json']);

const extOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; };

/** 'song.json' | 'book.json' | 'mpak' | 'score' | 'audio' | 'other' for a file name. */
export function fileKind(name, { scoreExtensions = SCORE_EXTENSIONS } = {}) {
    const lower = name.toLowerCase();
    if (lower === 'song.json') return 'song.json';
    if (lower === 'book.json') return 'book.json';
    const ext = extOf(name);
    if (ext === 'mpak') return 'mpak';
    if (scoreExtensions.includes(ext)) return 'score';
    if (AUDIO_EXTENSIONS.includes(ext)) return 'audio';
    return 'other';
}

/** The cache key under which a move leaves the score hashes for the new place's first reconcile (libraryLocation.moveLibrary; folderLibrary reads it). */
export const MOVED_HASHES_KEY = 'movedHashes';
