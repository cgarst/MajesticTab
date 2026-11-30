// storage/libraryMigrationPlan.js
// Stage 3 of the song-folder plan: a PURE planner for moving today's id-keyed library records (library_songs and stored_files,
// plus the setlist and recent references to songs) onto the path layout of song-folder-layout.md. It only reads the snapshot it is
// given and returns a plan; it never opens a database, a store or a file, and no part of the app calls it. Stage 6 owns running
// a migration on real data (with a snapshot to undo it first). A plan can be shown to the person as a dry run
// (`describeMigrationPlan`) before anything is done.
//
// Input (plain data; stored files carry no bytes, only their record fields):
//   {
//     songs:       [library_songs records]                  tabOptions[] hold fileStoreId, name, fileType, isAlbumRange, startPage, endPage
//     storedFiles: [{ id, name, size, type }]               stored_files records without `data`
//     setlists:    [{ id, items: [{ id, songId, tabId }] }]   optional
//     recents:     [{ id, librarySongId, tabId }]            optional
//   }
//
// Output: { moves, conflicts, unmapped, songs, references, notes }
//   moves       one per stored file to place: { op: 'move' | 'copy', store: 'stored_files', fromId, to, role, songId, tabId, name, size, warnings }
//               `copy` when a second place also needs the same stored file (the first is the move); the source id is deleted only by
//               stage 6, after every copy of it is verified.
//   conflicts   things the plan settled by a rule but a person may want to see: { kind, ... }
//                 'same-folder'    two song records map to one folder; the later one got " (2)" (nothing is merged)
//                 'case-twin'      two folder spellings that differ only in case; the first spelling is used for both
//   unmapped    what the plan could not place and leaves exactly where it is: { kind, ... }
//                 'tab-without-stored-file', 'stored-file-missing', 'stored-file-unreferenced', 'book-range-in-mixed-song',
//                 'range-without-book', 'path-invalid', 'reference-to-unknown-song'
//   songs       one per record placed: { songId, kind: 'song' | 'book' | 'slice', path, files, needsSongJson, overrides }
//               `overrides` holds the real title, artist or album where the folder name cannot (a cleaned name, a slice's own album);
//               a song with no file at all still needs a song.json, because a folder exists only while a file is under it.
//   references  setlist and recent entries to rewrite from a song id to its path: { store, recordId, itemId?, from, to, toFile }
//
// Where the layout file says "proposed" the choice that changes less behaviour was taken (logged in overnight/stage3.md):
//   - a song with no or unusable names gets the library's own words (Unknown Artist, Unknown Album), so nothing moves for them;
//   - two records for one title, artist and album are NOT merged (that is a duplicate-finder action); the later gets " (2)";
//   - a tab with no stored file (opened from a drive or from disk) is left alone and listed, never given a path;
//   - an album container's PDF becomes a book (Artist/Album/Books/<name>/), its other tabs become loose files at album level;
//   - a stored PDF used by tabs of two or more songs (and not already a container's book) becomes a book under the first-added song's
//     Artist/Album/Books/<name>/ (a `book-pdf` move); each song that used it is a slice (whole range when its tab has no pages), carrying its
//     own artist and album in `overrides`. Non-PDF shared files keep `copy`. A song that mixes the PDF with other tabs stays ordinary and its tab
//     is listed as 'book-range-in-mixed-song'. A custom song with no album puts the book under Custom Music/Books/<name>/.
//   - a song that mixes range tabs of a book with ordinary tabs becomes an ordinary song and its range tabs are listed.
// Folder identity is NFC and case-folded (foldName). Nothing is renamed that the layout would not also create.
import { cleanLayoutName, uniqueName, foldName, layoutNameProblems } from './layoutNames.js';
import { checkStorePath } from './contract.js';

/** Top-level names no artist may take (layout 2.6): the new tree's own, and the old structure's until stage 6 is done. */
export const RESERVED_TOP_LEVEL = Object.freeze(['_library', 'soundfonts', 'classtab', 'profile.json', 'packs', 'library.json', 'blobs', 'manifests', 'tombstones.json']);
/** Names a file may not take inside a song folder (layout 2.6). */
export const RESERVED_IN_SONG = Object.freeze(['sync', 'song.json', 'book.json']);
const MAX_PATH_BYTES = 1000;
const encoder = new TextEncoder();

const asArray = (v) => (Array.isArray(v) ? v : []);
const text = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const extOf = (name) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(name); return m ? m[1].toLowerCase() : ''; };
const stripExt = (name) => name.replace(/\.[A-Za-z0-9]{1,8}$/, '');
const join = (...parts) => parts.filter(Boolean).join('/');
const byAdded = (a, b) => (a.addedAt || 0) - (b.addedAt || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function planLibraryMigration(oldState = {}) {
    const songsIn = asArray(oldState.songs).filter((s) => s && typeof s === 'object' && s.id != null).slice().sort(byAdded);
    const storedById = new Map(asArray(oldState.storedFiles).filter((f) => f && f.id != null).map((f) => [f.id, f]));

    const moves = [];
    const conflicts = [];
    const unmapped = [];
    const songsOut = [];
    const referenced = new Set();           // stored file ids some tab points at
    const placed = new Map();               // stored file id -> first path it was planned to
    const pathOfSong = new Map();           // song id -> folder path
    const pathOfTab = new Map();            // `${songId}\u0000${tabId}` -> file path (or the slice folder)

    // Folder bookkeeping: each parent path has the folded names already claimed in it, and the first spelling used.
    const children = new Map();
    const claim = (parent, name, { kind = 'folder', owner = null } = {}) => {
        let set = children.get(parent);
        if (!set) { set = new Map(); children.set(parent, set); }
        const key = foldName(name);
        const hit = set.get(key);
        if (!hit) { set.set(key, { name, owner }); return { name, fresh: true }; }
        return { name: hit.name, fresh: false, owner: hit.owner, same: hit.name === name };
    };
    const takenIn = (parent) => new Set([...(children.get(parent)?.keys() ?? [])]);

    /** A shared folder (artist, album, Books): the first spelling by case wins, a case twin is reported. */
    const sharedFolder = (parent, raw, fallback) => {
        let name = cleanLayoutName(raw, { kind: 'folder', fallback });
        if (!parent && RESERVED_TOP_LEVEL.includes(foldName(name))) name = `${name}_`;
        const got = claim(parent, name);
        if (!got.fresh && !got.same) conflicts.push({ kind: 'case-twin', parent, used: got.name, other: name });
        return got.name;
    };

    // --- 1. album containers become books (their PDF) or album-level loose files ---
    const containers = songsIn.filter((s) => s.isAlbumTabContainer);
    const bookByFileId = new Map();         // stored file id -> { path, name }
    const containerPlans = [];
    for (const c of containers) {
        const artistDir = sharedFolder('', text(c.artist) || 'Unknown Artist', 'Unknown Artist');
        // Custom music's root books sit in a container whose album is the stand-in 'Custom Music' (the old library's name for the root): its books go
        // straight into Custom Music/Books/, as the old screen showed them at the top of Custom Music, not into a Custom Music/Custom Music folder
        const customRoot = artistDir === 'Custom Music' && (text(c.album) || text(c.title)) === 'Custom Music';
        const albumDir = customRoot ? '' : sharedFolder(artistDir, text(c.album) || text(c.title), 'Unknown Album');
        const albumPath = join(artistDir, albumDir);
        const plan = { song: c, albumPath, files: 0, overrides: {}, books: [] };
        containerPlans.push(plan);
        for (const tab of asArray(c.tabOptions)) {
            const stored = tab.fileStoreId != null ? storedById.get(tab.fileStoreId) : null;
            if (tab.fileStoreId == null) { unmapped.push({ kind: 'tab-without-stored-file', songId: c.id, tabId: tab.id, name: text(tab.name), providerId: tab.providerId ?? null }); continue; }
            referenced.add(tab.fileStoreId);
            if (!stored) { unmapped.push({ kind: 'stored-file-missing', songId: c.id, tabId: tab.id, fileStoreId: tab.fileStoreId, name: text(tab.name) }); continue; }
            const fileName = stored.name || tab.name;
            const isPdf = extOf(fileName) === 'pdf' || String(tab.fileType).toLowerCase() === 'pdf';
            if (isPdf && !bookByFileId.has(tab.fileStoreId)) {
                const bookPath = placeBook(albumPath, c.id, tab, stored, fileName);
                if (!bookPath) continue;
                plan.books.push(bookPath);
            } else {
                const name = fileNameIn(albumPath, fileName, tab);
                if (!pathUsable(join(albumPath, name.name))) { unmapped.push({ kind: 'path-invalid', songId: c.id, tabId: tab.id, path: join(albumPath, name.name) }); continue; }
                const move = { op: placed.has(tab.fileStoreId) ? 'copy' : 'move', store: 'stored_files', fromId: tab.fileStoreId, to: join(albumPath, name.name), role: 'album-file', songId: c.id, tabId: tab.id, name: stored.name || text(tab.name), size: stored.size ?? null, warnings: name.warnings };
                if (!placed.has(tab.fileStoreId)) placed.set(tab.fileStoreId, move.to);
                moves.push(move);
                pathOfTab.set(`${c.id}\u0000${tab.id}`, move.to);
                plan.files++;
            }
        }
        // the container itself has no folder of its own: its file sits in the book or at album level
        pathOfSong.set(c.id, albumPath);
    }

    // --- 1b. a PDF that two or more songs use becomes a book; each song that used it becomes a slice (step 2) ---
    // A shared file exists only as a book (plan: "shared files exist only as books"). The book goes under the first song's (by addedAt, then id)
    // Artist/Album/Books/<name>/. A song that mixes the PDF with other tabs stays an ordinary song; step 2 lists its tab. Non-PDF files keep `copy`.
    const sharedPdfIds = new Set();
    {
        const users = new Map();            // stored file id -> { songIds:Set, first: { song, tab } }
        for (const s of songsIn) {
            if (s.isAlbumTabContainer) continue;
            for (const tab of asArray(s.tabOptions)) {
                if (tab.fileStoreId == null || bookByFileId.has(tab.fileStoreId)) continue;
                const stored = storedById.get(tab.fileStoreId);
                if (!stored) continue;
                if (!(extOf(stored.name || tab.name) === 'pdf' || String(tab.fileType).toLowerCase() === 'pdf')) continue;
                let u = users.get(tab.fileStoreId);
                if (!u) { u = { songIds: new Set(), first: { song: s, tab, stored } }; users.set(tab.fileStoreId, u); }
                u.songIds.add(s.id);
            }
        }
        for (const [fileId, u] of users) {
            if (u.songIds.size < 2) continue;
            const { song, tab, stored } = u.first;
            const home = rawHome(song);
            const artistDir = sharedFolder('', home.artistRaw, 'Unknown Artist');
            const albumDir = home.noAlbumLevel ? '' : sharedFolder(artistDir, home.albumRaw, 'Unknown Album');
            referenced.add(fileId);
            if (placeBook(join(artistDir, albumDir), song.id, tab, stored, stored.name || tab.name)) sharedPdfIds.add(fileId);
        }
    }

    // --- 2. ordinary songs and slices ---
    for (const s of songsIn) {
        if (s.isAlbumTabContainer) continue;
        const tabs = asArray(s.tabOptions);
        const isRange = (t) => t.fileStoreId != null && (Boolean(t.isAlbumRange) || sharedPdfIds.has(t.fileStoreId));
        const rangeTabs = tabs.filter(isRange);
        const bookIds = new Set(rangeTabs.map((t) => t.fileStoreId));
        const sliceOf = rangeTabs.length > 0 && rangeTabs.length === tabs.length && bookIds.size === 1 && bookByFileId.has(rangeTabs[0].fileStoreId)
            ? bookByFileId.get(rangeTabs[0].fileStoreId) : null;

        const title = text(s.title) || 'Untitled Song';
        const { artistRaw, albumRaw, noAlbumLevel } = rawHome(s);
        const overrides = {};
        let folderPath;

        if (sliceOf) {
            const name = songFolderName(sliceOf.path, title, s.id);
            folderPath = join(sliceOf.path, name.name);
            overrides.artist = artistRaw; overrides.album = albumRaw;      // a slice's own artist and album (plan: required in its song.json)
            if (name.name !== title) overrides.title = title;
            if (name.collided) conflicts.push({ kind: 'same-folder', path: folderPath, songIds: [name.owner, s.id], resolved: 'suffix' });
        } else {
            const artistDir = sharedFolder('', artistRaw, 'Unknown Artist');
            const albumDir = noAlbumLevel ? '' : sharedFolder(artistDir, albumRaw, 'Unknown Album');
            const parent = join(artistDir, albumDir);
            const name = songFolderName(parent, title, s.id);
            folderPath = join(parent, name.name);
            if (artistDir !== artistRaw) overrides.artist = artistRaw;
            if (albumDir && albumDir !== albumRaw) overrides.album = albumRaw;
            if (name.name !== title) overrides.title = title;
            if (name.collided) conflicts.push({ kind: 'same-folder', path: folderPath, songIds: [name.owner, s.id], resolved: 'suffix' });
        }
        pathOfSong.set(s.id, folderPath);

        const songMoves = [];
        const songUnmapped = [];
        const takenFiles = new Set(RESERVED_IN_SONG);
        const fileOfId = new Map();
        for (const tab of tabs) {
            if (tab.fileStoreId == null) { songUnmapped.push({ kind: 'tab-without-stored-file', songId: s.id, tabId: tab.id, name: text(tab.name), providerId: tab.providerId ?? null }); continue; }
            referenced.add(tab.fileStoreId);
            if (isRange(tab)) {
                if (sliceOf) { pathOfTab.set(`${s.id}\u0000${tab.id}`, folderPath); continue; }
                const known = bookByFileId.has(tab.fileStoreId);
                songUnmapped.push({ kind: known ? 'book-range-in-mixed-song' : 'range-without-book', songId: s.id, tabId: tab.id, fileStoreId: tab.fileStoreId, startPage: tab.startPage ?? null, endPage: tab.endPage ?? null });
                continue;
            }
            const stored = storedById.get(tab.fileStoreId);
            if (!stored) { songUnmapped.push({ kind: 'stored-file-missing', songId: s.id, tabId: tab.id, fileStoreId: tab.fileStoreId, name: text(tab.name) }); continue; }
            if (fileOfId.has(tab.fileStoreId)) { pathOfTab.set(`${s.id}\u0000${tab.id}`, fileOfId.get(tab.fileStoreId)); continue; }   // two tabs, one file
            const nm = fileNameIn(folderPath, stored.name || tab.name, tab, takenFiles);
            takenFiles.add(foldName(nm.name));
            const to = join(folderPath, nm.name);
            fileOfId.set(tab.fileStoreId, to);
            songMoves.push({ op: placed.has(tab.fileStoreId) ? 'copy' : 'move', store: 'stored_files', fromId: tab.fileStoreId, to, role: 'score', songId: s.id, tabId: tab.id, name: stored.name || text(tab.name), size: stored.size ?? null, warnings: nm.warnings });
            pathOfTab.set(`${s.id}\u0000${tab.id}`, to);
        }

        // A path the contract refuses (or an S3 key too long) cannot be written anywhere: the song's files stay where they are.
        const bad = [folderPath, ...songMoves.map((m) => m.to)].find((p) => !pathUsable(p));
        if (bad) {
            unmapped.push({ kind: 'path-invalid', songId: s.id, path: bad });
            for (const t of songUnmapped) unmapped.push(t);
            songsOut.push({ songId: s.id, kind: sliceOf ? 'slice' : 'song', path: folderPath, files: 0, needsSongJson: true, overrides, invalid: true });
            continue;
        }
        for (const m of songMoves) { if (!placed.has(m.fromId)) placed.set(m.fromId, m.to); moves.push(m); }
        for (const t of songUnmapped) unmapped.push(t);
        const files = songMoves.length;
        songsOut.push({ songId: s.id, kind: sliceOf ? 'slice' : 'song', path: folderPath, files, needsSongJson: files === 0 && !sliceOf ? true : Object.keys(overrides).length > 0, overrides });
    }

    // --- 3. stored files nothing points at ---
    for (const [id, f] of storedById) {
        if (!referenced.has(id)) unmapped.push({ kind: 'stored-file-unreferenced', fileStoreId: id, name: text(f.name), size: f.size ?? null });
    }

    // --- 4. references to rewrite ---
    const references = [];
    const tabPath = (songId, tabId) => (tabId == null ? null : pathOfTab.get(`${songId}\u0000${tabId}`) ?? null);
    for (const list of asArray(oldState.setlists)) {
        for (const item of asArray(list?.items)) {
            const to = pathOfSong.get(item?.songId);
            if (!to) { unmapped.push({ kind: 'reference-to-unknown-song', store: 'library_setlists', recordId: list.id, itemId: item?.id ?? null, songId: item?.songId ?? null }); continue; }
            references.push({ store: 'library_setlists', recordId: list.id, itemId: item.id ?? null, from: item.songId, to, toFile: tabPath(item.songId, item.tabId) });
        }
    }
    for (const r of asArray(oldState.recents)) {
        if (!r || r.librarySongId == null) continue;
        const to = pathOfSong.get(r.librarySongId);
        if (!to) { unmapped.push({ kind: 'reference-to-unknown-song', store: 'library_recents', recordId: r.id, songId: r.librarySongId }); continue; }
        references.push({ store: 'library_recents', recordId: r.id, from: r.librarySongId, to, toFile: tabPath(r.librarySongId, r.tabId) });
    }

    // containers: one entry per container that placed loose files but no book, so its album shows in the report
    for (const p of containerPlans) {
        if (p.files > 0) songsOut.push({ songId: p.song.id, kind: 'album-files', path: p.albumPath, files: p.files, needsSongJson: false, overrides: {} });
    }

    const notes = [];
    const noFile = songsOut.filter((s) => s.kind === 'song' && s.files === 0 && !s.invalid).length;
    if (noFile) notes.push(`${noFile} song record(s) have no stored file; a folder exists only while a file is in it, so each needs a song.json written to appear`);
    return { moves, conflicts, unmapped, songs: songsOut, references, notes };

    // ---- helpers (closures over the registries above) ----
    /** Places one PDF as a book under `<albumPath>/Books/<name>/` with a `book-pdf` move. Returns the book path, or null when the path is unusable. */
    function placeBook(albumPath, ownerId, tab, stored, fileName) {
        const booksDir = sharedFolder(albumPath, 'Books', 'Books');
        const booksPath = join(albumPath, booksDir);
        const bookName = claim(booksPath, cleanLayoutName(stripExt(text(tab.name) || text(fileName)), { kind: 'folder', fallback: 'Book' }), { owner: ownerId });
        let finalName = bookName.name;
        if (!bookName.fresh) {
            finalName = uniqueName(finalName, takenIn(booksPath), { kind: 'folder' });
            claim(booksPath, finalName, { owner: ownerId });
        }
        const bookPath = join(booksPath, finalName);
        const pdfName = fileNameIn(bookPath, fileName, tab);
        if (!pathUsable(join(bookPath, pdfName.name))) { unmapped.push({ kind: 'path-invalid', songId: ownerId, tabId: tab.id, path: join(bookPath, pdfName.name) }); return null; }
        bookByFileId.set(tab.fileStoreId, { path: bookPath, containerId: ownerId });
        const move = { op: 'move', store: 'stored_files', fromId: tab.fileStoreId, to: join(bookPath, pdfName.name), role: 'book-pdf', songId: ownerId, tabId: tab.id, name: stored.name || text(tab.name), size: stored.size ?? null, warnings: pdfName.warnings };
        moves.push(move);
        placed.set(tab.fileStoreId, move.to);
        pathOfTab.set(`${ownerId}\u0000${tab.id}`, move.to);
        songsOut.push({ songId: ownerId, tabId: tab.id, kind: 'book', path: bookPath, files: 1, needsSongJson: false, overrides: {} });
        return bookPath;
    }

    /** The artist, album and custom-music facts of a song record, as the library words them. */
    function rawHome(s) {
        const artistRaw = text(s.artist) || (s.isCustom ? 'Custom Music' : 'Unknown Artist');
        const albumRaw = text(s.album) || (s.isCustom ? text(s.folderPath) : '') || 'Unknown Album';
        // Custom music has its own top-level folder: Custom Music/<Song>, or Custom Music/<its folder>/<Song>. It gets no "Unknown Album" level.
        const isCustomSong = Boolean(s.isCustom) || (artistRaw === 'Custom Music' && !text(s.album));
        return { artistRaw, albumRaw, isCustomSong, noAlbumLevel: isCustomSong && !(text(s.album) || text(s.folderPath)) };
    }

    function songFolderName(parent, title, songId) {
        const cleaned = cleanLayoutName(title, { kind: 'folder', fallback: 'Untitled Song' });
        const got = claim(parent, cleaned, { owner: songId });
        if (got.fresh) return { name: got.name, collided: false };
        const unique = uniqueName(cleaned, takenIn(parent), { kind: 'folder' });
        claim(parent, unique, { owner: songId });
        return { name: unique, collided: true, owner: got.owner };
    }

    function fileNameIn(dir, rawName, tab, taken) {
        const warnings = [];
        let name = cleanLayoutName(text(rawName) || text(tab?.name), { kind: 'file', fallback: 'Untitled' });
        if (!extOf(name)) warnings.push('no-extension');
        if (RESERVED_IN_SONG.includes(foldName(name))) name = `${name}_`;
        const set = taken ?? (children.get(`file:${dir}`) ? new Set(children.get(`file:${dir}`).keys()) : new Set());
        if (set.has(foldName(name))) name = uniqueName(name, set, { kind: 'file' });
        if (!taken) { claim(`file:${dir}`, name); }
        return { name, warnings };
    }
}

/** False for a path the contract refuses or one over the S3 key budget. App-cleaned names cannot reach it (at most about 970 bytes); it guards against a rule changing. */
export function pathUsable(path) {
    try { checkStorePath(path); } catch (_) { return false; }
    if (encoder.encode(path).length > MAX_PATH_BYTES) return false;
    return path.split('/').every((seg) => layoutNameProblems(seg, { kind: 'file' }).filter((c) => c !== 'mpak-suffix').length === 0);
}

/**
 * The dry-run report of a plan: counts and plain lines a person can read before anything is done. Pure.
 * { counts: { songs, books, slices, filesToMove, filesToCopy, conflicts, unmapped, references }, lines: string[] }
 */
export function describeMigrationPlan(plan) {
    const moves = asArray(plan?.moves);
    const songs = asArray(plan?.songs);
    const counts = {
        songs: songs.filter((s) => s.kind === 'song').length,
        books: songs.filter((s) => s.kind === 'book').length,
        slices: songs.filter((s) => s.kind === 'slice').length,
        filesToMove: moves.filter((m) => m.op === 'move').length,
        filesToCopy: moves.filter((m) => m.op === 'copy').length,
        conflicts: asArray(plan?.conflicts).length,
        unmapped: asArray(plan?.unmapped).length,
        references: asArray(plan?.references).length,
    };
    const lines = [
        `${counts.songs} songs, ${counts.books} books and ${counts.slices} slices would get a folder.`,
        `${counts.filesToMove} stored files would be moved and ${counts.filesToCopy} copied; a copy is kept until every use of the source is verified.`,
        `${counts.references} setlist and recent entries would be rewritten to paths.`,
    ];
    for (const c of asArray(plan?.conflicts)) {
        lines.push(c.kind === 'same-folder' ? `Two records share the folder ${c.path.replace(/ \(\d+\)$/, '')}; the later one becomes ${c.path}. Nothing is merged.`
            : `Folder spellings ${c.used} and ${c.other} differ only in case; both use ${c.used}.`);
    }
    const byKind = new Map();
    for (const u of asArray(plan?.unmapped)) byKind.set(u.kind, (byKind.get(u.kind) || 0) + 1);
    for (const [kind, n] of [...byKind].sort()) lines.push(`${n} left in place: ${kind}.`);
    for (const n of asArray(plan?.notes)) lines.push(n);
    return { counts, lines };
}
