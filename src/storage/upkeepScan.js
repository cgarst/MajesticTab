// storage/upkeepScan.js
// Stage 5, part 3: the upkeep scan ("Upkeep: other files" in the song-folder plan). One pure function over what reconcile and the runtime
// merge already computed: it lists what is left over in every song and book folder and in the levels above them, as rows of data. It reads
// no file and writes, moves or deletes nothing; two-step deletes, confirmation and the work itself are the interface's. Unwired.
//
// Input
//   reconciled  the `reconcile(...)` result (roots, unfiled, issues, state.table, flags)
//   views       { [root path]: view } or a Map: the `buildSongView`/`loadSongView` views (they know song.json's `ignored`, its entries and sync names)
//   folders     optional: every folder path the store reports, for stores that list folders (a file listing cannot show an empty one); without it no
//               empty folder is found
//
// Row kinds (kind): 'other-file' (not a pack, not named in song.json, not a recognised score or audio: images, text that is not a score, `.zip`...),
// 'conflicted-copy' (`Song (1).flac`, "conflicted copy", " - Copy": a second copy of a file that exists, unmapped, or a score with the same
// sha256), 'partial-upload' (`.part`, `.crdownload`, `.partial`, `.tmp`, a trailing `~`), 'unnamed-sync' (a `sync/` file song.json does not
// name; a tab folder's `<Tab>/sync/` is named by the tab folder), 'missing-entry' (a song.json entry whose file is gone), 'empty-folder',
// 'nothing-usable' (a song folder with nothing to play), 'both-markers' (song.json and book.json), 'stem-group-and-score' (a folder with stems.json and a score, never guessed), 'book-pdf-missing' (a slice whose book PDF
// is not there), 'name-problem' (a hand-made name that breaks the portable rules, layoutNames.js), 'unreadable-name' (the store lists a name it refuses).
// System files (.DS_Store, Thumbs.db, desktop.ini, AppleDouble `._` files) are hidden and never listed; so is a hidden case twin's folder.
//
// Each row: { id, kind, path, size, modifiedTime, level, actions, ... }. `size` and `modifiedTime` are null where there is none (a missing file).
// `actions` is the list of what the interface may offer, as data: { action: 'delete', paths: [...] } (the files to delete; deleting is the interface's two-step),
// { action: 'keep', ignore: { folder, doc: 'song.json'|'book.json', entry, createsDoc } } (Keep adds `entry` to that document's `ignored`; planIgnore in
// unmappedAssign.js makes the change), { action: 'relink', ... } is in classifyUnmapped, not here. A row with an empty `actions` needs a person's decision
// that is not a delete or a keep (a name to fix, both markers, a missing PDF); `suggestedName` and `detail` carry what is known.
//
// Choices (the option that changes less behaviour):
//  - A book folder's own `sync/` files are listed as unnamed like a song's.
//  - Above song level Keep is remembered in `_library/ignored/` (`keepFile` in libraryRecords.js): the row's keep action is { action: 'keep', ignoreRecord: { path, size } },
//    and the caller passes the kept list as `ignored` so a kept file with the same size is not listed again (a changed size asks again).
//  - A song folder with nothing usable offers Delete only when it holds no `.mpak` and no unreadable pack (a damaged pack is never suggested for deletion).
//  - A missing entry offers no delete: removing the entry is a song.json change that needs its own plan (not built).
//  - Windows' 260-character path limit is not checked here.
import { fileKind, RESERVED_TOP_LEVEL } from './songFolderReconcile.js';
import { cleanLayoutName, foldName, isInvisibleFile, layoutNameProblems } from './layoutNames.js';
import { ignoredIndex, isIgnored } from './libraryRecords.js';
import { copyOriginalName, looksLikeCopy, TEXT_EXTENSIONS } from './unmappedFiles.js';

const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
const parentOf = (path) => { const i = path.lastIndexOf('/'); return i < 0 ? '' : path.slice(0, i); };
const extOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; };
const PARTIAL = /(\.part|\.partial|\.crdownload|\.download|\.tmp|~)$/i;
const isPartial = (name) => PARTIAL.test(name);
const lookup = (views, path) => (views instanceof Map ? views.get(path) : views?.[path]);

export function scanUpkeep(reconciled, { views = {}, folders = null, ignored = [] } = {}) {
    const kept = ignoredIndex(ignored);
    const table = reconciled.state?.table || {};
    const reserved = new Set(RESERVED_TOP_LEVEL.map(foldName));
    const rows = [];
    const notScanned = [];
    const add = (row) => rows.push({ size: null, modifiedTime: null, actions: [], ...row, id: `${row.kind}:${row.path}` });
    const fileRow = (kind, path, extra = {}) => {
        const e = table[path] || {};
        add({ kind, path, size: e.size ?? null, modifiedTime: e.modifiedTime ?? null, ...extra });
    };
    const visibleTop = (path) => !reserved.has(foldName(path.split('/')[0])) && path.includes('/');

    // ---- per folder
    for (const root of reconciled.roots) {
        if (root.hidden) continue;
        const view = lookup(views, root.path);
        if (!view) { notScanned.push(root.path); continue; }
        const docName = root.kind === 'book' ? 'book.json' : 'song.json';
        const keep = (rel) => ({ action: 'keep', ignore: { folder: root.path, doc: docName, entry: rel, createsDoc: root.kind === 'book' ? !view.hasBookJson : !view.hasSongJson } });
        const del = (rel) => ({ action: 'delete', paths: [`${root.path}/${rel}`] });
        const byRel = new Map(root.files.map((f) => [f.rel, f]));
        const rowFor = (kind, rel, extra = {}) => {
            const f = byRel.get(rel);
            add({ kind, path: `${root.path}/${rel}`, size: f?.size ?? null, modifiedTime: f?.modifiedTime ?? null, level: 'song', folder: root.path, rel, actions: [del(rel), keep(rel)], ...extra });
        };
        const seen = new Set();
        const mark = (rel) => { seen.add(rel); };

        for (const rel of view.unmapped.other) {
            mark(rel);
            const name = baseName(rel);
            rowFor(isPartial(name) ? 'partial-upload' : looksLikeCopy(name) ? 'conflicted-copy' : 'other-file', rel);
        }
        // second copies of audio and scores: only when the file they were copied from is there (and, for a score, has the same hash)
        for (const rel of view.unmapped.audio) {
            const orig = copyOriginalName(rel);
            if (orig && byRel.has(orig) && !seen.has(rel)) { mark(rel); rowFor('conflicted-copy', rel, { copyOf: orig }); }
        }
        for (const [rel, sha] of Object.entries(root.scoreHashes || {})) {
            const orig = copyOriginalName(rel);
            if (orig && root.scoreHashes[orig] === sha && !seen.has(rel)) { mark(rel); rowFor('conflicted-copy', rel, { copyOf: orig, sameContent: true }); }
        }
        for (const rel of view.unnamedSync) rowFor('unnamed-sync', rel);
        for (const m of view.missing) {
            add({ kind: 'missing-entry', path: `${root.path}/${m.path}`, level: 'song', folder: root.path, rel: m.path, recording: m.recording, actions: [] });
        }
        for (const p of view.problems) {
            if (p.code === 'sync-file-unreadable' && p.detail === 'missing' && p.file) add({ kind: 'missing-entry', path: `${root.path}/${p.file}`, level: 'song', folder: root.path, rel: p.file, detail: 'sync-file', actions: [] });
            else if (p.code === 'book-pdf-missing') add({ kind: 'book-pdf-missing', path: root.path, level: 'song', folder: root.path, book: p.book, sha256: p.sha256, actions: [] });
        }
        const total = root.files.reduce((n, f) => n + (f.size || 0), 0);
        const latest = root.files.map((f) => f.modifiedTime).filter(Boolean).sort().pop() ?? null;
        if (view.problems.some((p) => p.code === 'nothing-usable') && root.kind === 'song') {
            // A folder that holds only its song.json is a metadata-only song (a song with no tab yet, as a converted library has many): that is a
            // normal state, not a problem, and its song.json is never offered for deletion. Other files in such a folder are listed without song.json.
            const loose = root.files.filter((f) => f.rel !== 'song.json');
            if (loose.length) {
                const risky = root.parts.mpak.length > 0 || view.problems.some((p) => p.code === 'pack-unreadable');
                add({ kind: 'nothing-usable', path: root.path, size: loose.reduce((n, f) => n + (f.size || 0), 0), modifiedTime: latest, level: 'song', folder: root.path, files: loose.length, actions: risky ? [] : [{ action: 'delete', paths: loose.map((f) => f.path) }], detail: risky ? 'holds-a-pack' : null });
            }
        }
        for (const f of root.flags) if (f.code === 'stem-group-and-score') add({ kind: 'stem-group-and-score', path: `${root.path}/${f.dir}`, level: 'song', folder: root.path, dir: f.dir, actions: [] });   // stems.json and a score in one folder: a person decides
        if (root.flags.some((f) => f.code === 'both-markers')) add({ kind: 'both-markers', path: root.path, size: total, modifiedTime: latest, level: 'song', folder: root.path, actions: [] });
    }

    // ---- above song level: files the folders do not own
    for (const u of reconciled.unfiled) {
        const name = baseName(u.path), kind = fileKind(name);
        const isOther = kind === 'other' || kind === 'song.json' || kind === 'book.json';
        if (!isOther || isIgnored(kept, u.path, table[u.path]?.size ?? null)) continue;
        fileRow(isPartial(name) ? 'partial-upload' : looksLikeCopy(name) ? 'conflicted-copy' : 'other-file', u.path, { level: 'above-song', folder: u.dir, actions: [{ action: 'delete', paths: [u.path] }, { action: 'keep', ignoreRecord: { path: u.path, size: table[u.path]?.size ?? null } }] });
    }
    // partial uploads are invisible files for reconcile (it never reads them), so they come from the listing
    for (const path of Object.keys(table)) {
        if (!isInvisibleFile(path) || !visibleTop(path)) continue;
        const name = baseName(path);
        if (!/\.part$/i.test(name)) continue;            // .DS_Store, Thumbs.db, desktop.ini and ._ files stay hidden
        const root = reconciled.roots.find((r) => path.startsWith(`${r.path}/`));
        fileRow('partial-upload', path, { level: root ? 'song' : 'above-song', folder: parentOf(path), actions: [{ action: 'delete', paths: [path] }] });
    }

    // ---- hand-made names (every folder and file name of a visible path, once)
    const checked = new Set();
    for (const path of Object.keys(table)) {
        if (isInvisibleFile(path) || !visibleTop(path)) continue;
        const segs = path.split('/');
        for (let i = 0; i < segs.length; i++) {
            const prefix = segs.slice(0, i + 1).join('/');
            if (checked.has(prefix)) continue;
            checked.add(prefix);
            const isFile = i === segs.length - 1;
            const problems = layoutNameProblems(segs[i], { kind: isFile ? 'file' : 'folder' });
            if (problems.length) {
                const e = isFile ? table[path] : null;
                add({ kind: 'name-problem', path: prefix, size: e?.size ?? null, modifiedTime: e?.modifiedTime ?? null, level: isFile ? 'file' : 'folder', problems, suggestedName: cleanLayoutName(segs[i], { kind: isFile ? 'file' : 'folder' }), actions: [] });
            }
        }
    }
    for (const issue of reconciled.issues || []) if (issue.code === 'unreadable-name') add({ kind: 'unreadable-name', path: issue.path, detail: issue.reason, actions: [] });

    // ---- empty folders (only when the store reports folders)
    if (Array.isArray(folders)) {
        const prefixes = Object.keys(table).map((p) => `${p}/`);
        for (const dir of [...new Set(folders)].sort()) {
            if (!dir.includes('/') || reserved.has(foldName(dir.split('/')[0]))) continue;
            if (!prefixes.some((p) => p.startsWith(`${dir}/`))) add({ kind: 'empty-folder', path: dir, level: 'folder', actions: [{ action: 'delete', paths: [`${dir}/`] }] });
        }
    }

    rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
    const byKind = {};
    for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
    return {
        rows, notScanned: notScanned.sort(),
        counts: { total: rows.length, byKind, bytes: rows.reduce((n, r) => n + (r.size || 0), 0) },
    };
}
