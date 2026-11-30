// storage/songFolderReconcile.js
// Reconcile: read one store's listing and say what is in it, as the song-folder layout sees it (plan "Layout" and "Files that are not
// mapped"; ~/code/MajesticTab-local/song-folder-layout.md section 4). Nothing calls this yet (stage 4, unwired).
//
// What it does: lists the store (through detectChanges, so a store with a change feed costs one call when nothing moved), groups the
// files by folder, classifies each folder as a song, a book, a container, or flagged (both markers), fingerprints every song from its
// listing (path, size, version: nothing is read), compares with the device's cache, hashes new or changed loose scores through an
// injected `hashFile`, and matches a vanished folder with an appeared one whose file list (relative names and sizes) is the same,
// which is a rename made outside the app.
//
// A book folder (book.json) is classified like a song folder for the files that are not its PDFs: `parts.pdfs` are the book's PDFs (never
// tabs of the book, never hashed here), `parts.scores`, `audio`, `mpak`, `sync` and `other` are as for a song. Child folders of a book are slices.
//
// A tab folder (decided 2026-11-24, "a folder per score"): a subfolder of a song folder with exactly one score, no song.json and no book.json
// holds one tab of the song: `parts.tabFolders` lists { dir, score, sync } for it (`score` is its rel path, `sync` the rel paths of its
// `sync/*.json` mapping files). Its other files are `parts.other`. A subfolder with song.json, or with several scores, or none, is
// still flagged nested. Only a song folder (or a slice) holds tab folders, a book folder does not, and a folder is recognised as a song
// by its own song.json or its own content, never by a tab folder alone. In practice only a folder with song.json holds tab folders: without it,
// a folder with a score in a subfolder cannot be told from an album with loose files above song folders (an unmarked folder with a candidate
// below it stays a container, as before), so the subfolder stays a song of its own. The writer (not built) creates song.json with the first tab folder.
//
// A stem group (decided 2026-11-24, wiring step 3b): a subfolder of a song folder that holds `stems.json` (stemsJson.js) and no score, song.json, book.json or
// pack manifest is one stem recording: `parts.stemGroups` lists { dir, stemsJson (rel path), audio (rel paths) } for it. Its audio and its stems.json are not
// `parts.other` (so they are not listed as stray); anything else in it still is. A folder with stems.json AND a score is not guessed: it is flagged
// `stem-group-and-score` (with `dir`), is not a tab folder and not a stem group, and its files stay as they were for a nested folder.
//
// What it never does: write, delete, rename or repair anything in the store (it is handed a store and only calls list, stat and
// changesSince), branch on a provider's name (it reads `capabilities` only), or create song.json on first sight.
//
// State (`state` in, `result.state` out) is a plain object the caller keeps per location on the device only (like feedState.js; it is
// never written to the store and never synced): { table, token, songs, hashes }. Losing it only costs a full listing and re-reading.
import { CAPABILITIES, checkStorePath } from './contract.js';
import { detectChanges } from './changeFeed.js';
import { foldName, isInvisibleFile, layoutNameProblems, listingFingerprint } from './layoutNames.js';

/** The plan's table of scores ("Files that are not mapped"), plus the spec's text scores. Decided 2026-11-24: every .txt in a song folder is a tab (a stray notes.txt too). */
export const SCORE_EXTENSIONS = Object.freeze(['gp', 'gp3', 'gp4', 'gp5', 'gpx', 'musicxml', 'mxl', 'mscz', 'mid', 'pdf', 'txt', 'abc', 'atex']);
export const AUDIO_EXTENSIONS = Object.freeze(['flac', 'mp3', 'm4a', 'ogg', 'opus', 'wav']);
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

const parentOf = (path) => { const i = path.lastIndexOf('/'); return i < 0 ? '' : path.slice(0, i); };
const baseOf = (path) => path.slice(path.lastIndexOf('/') + 1);
/** The cache key under which a move leaves the score hashes for the new place's first reconcile (libraryLocation.moveLibrary; folderLibrary reads it). */
export const MOVED_HASHES_KEY = 'movedHashes';
const hashKey = (e) => `${e.path}\u0000${e.size}\u0000${e.version}`;
const versions = (table) => Object.fromEntries(Object.entries(table).map(([p, e]) => [p, e.version]));

/** The listing as { path: { size, version, modifiedTime } }, from the feed when it can answer and from list() otherwise. */
async function readTable(store, state) {
    let listing = null;
    const stats = new Map();
    // detectChanges only touches these four members; the wrapper records what it read so no second call is needed.
    const spy = {
        capabilities: store.capabilities,
        changesSince: store.changesSince ? store.changesSince.bind(store) : undefined,
        stat: async (path) => { const e = await store.stat(path); if (e) stats.set(path, e); return e; },
        list: async (prefix) => { listing = await store.list(prefix); return listing; },
    };
    const det = await detectChanges(spy, state?.table ? { files: versions(state.table), token: state.token ?? null } : null);
    const next = det.commit();
    let table;
    if (det.full) {
        table = Object.fromEntries((listing || []).map((e) => [e.path, { size: e.size, version: e.version, modifiedTime: e.modifiedTime }]));
    } else {
        table = { ...state.table };
        for (const c of det.changes) {
            if (c.kind === 'removed') delete table[c.path];
            else { const e = stats.get(c.path); if (e) table[c.path] = { size: e.size, version: e.version, modifiedTime: e.modifiedTime }; }
        }
    }
    return { table, token: next.token ?? null, full: det.full, changes: det.changes };
}

/**
 * @param store   a store (contract.js); only list, stat, changesSince and capabilities are used
 * @param opts.state          what the last call returned as `result.state`, or null
 * @param opts.hashFile       async (path, entry) -> sha256 hex, for loose scores that are new or changed; without it none are hashed
 * @param opts.scoreExtensions  override the score extensions (see SCORE_EXTENSIONS)
 */
export async function reconcile(store, { state = null, hashFile = null, scoreExtensions = SCORE_EXTENSIONS } = {}) {
    const kind = (name) => fileKind(name, { scoreExtensions });
    const { table, token, full, changes } = await readTable(store, state);
    const issues = [];
    const reservedFold = new Set(RESERVED_TOP_LEVEL.map(foldName));

    // ---- 1. which files take part
    const files = [];            // { path, size, version, modifiedTime }
    const unreadable = [];
    let reservedFiles = 0, rootFiles = 0, invisible = 0;
    for (const [path, e] of Object.entries(table)) {
        if (isInvisibleFile(path)) { invisible++; continue; }
        try { checkStorePath(path); } catch (err) { unreadable.push({ path, reason: err.message }); continue; }   // listed but the store refuses it
        const segs = path.split('/');
        if (reservedFold.has(foldName(segs[0]))) { reservedFiles++; continue; }
        if (segs.length === 1) { rootFiles++; continue; }
        files.push({ path, ...e });
    }

    // ---- 2. folders
    const dirs = new Map();       // path -> { path, depth, files:[{name, entry}], subdirs:Set }
    const dirOf = (path) => {
        let d = dirs.get(path);
        if (!d) { d = { path, depth: path.split('/').length, files: [], subdirs: new Set() }; dirs.set(path, d); }
        return d;
    };
    for (const entry of files) {
        const segs = entry.path.split('/');
        for (let i = 1; i < segs.length; i++) {
            const p = segs.slice(0, i).join('/');
            dirOf(p);
            if (i > 1) dirOf(segs.slice(0, i - 1).join('/')).subdirs.add(p);
        }
        dirOf(parentOf(entry.path)).files.push({ name: baseOf(entry.path), entry });
    }
    const hasFile = (d, name) => d.files.some((f) => f.name.toLowerCase() === name);
    const isPackDir = (d) => hasFile(d, 'manifest.json') && !hasFile(d, 'song.json') && !hasFile(d, 'book.json');
    const isSyncDir = (d) => baseOf(d.path).toLowerCase() === 'sync' && d.subdirs.size === 0 && d.files.length > 0 && d.files.every((f) => extOf(f.name) === 'json');
    const hasContent = (d) => d.files.some((f) => ['mpak', 'score', 'audio'].includes(kind(f.name))) || [...d.subdirs].some((s) => isPackDir(dirs.get(s)));
    // a folder with stems.json (and no song.json or book.json) is never a song of its own: it is a stem group of the song around it, or flagged there (see the header)
    const isStemsDir = (d) => hasFile(d, 'stems.json') && !hasFile(d, 'song.json') && !hasFile(d, 'book.json') && !isPackDir(d) && !isSyncDir(d);
    const isCandidate = (d) => !isPackDir(d) && !isSyncDir(d) && !isStemsDir(d) && (hasFile(d, 'song.json') || hasFile(d, 'book.json') || hasContent(d));

    const withCandidateBelow = new Set();
    for (const d of dirs.values()) {
        if (!isCandidate(d)) continue;
        for (let p = parentOf(d.path); p; p = parentOf(p)) withCandidateBelow.add(p);
    }

    // ---- 3. roots: a folder with song.json or content is a song, one with book.json is a book, both markers are flagged and not guessed
    const roots = new Map();
    const underRoot = (path) => { for (let p = parentOf(path); p; p = parentOf(p)) { const r = roots.get(p); if (r) return r; } return null; };
    for (const d of [...dirs.values()].sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : 1))) {
        if (!isCandidate(d)) continue;
        const song = hasFile(d, 'song.json'), book = hasFile(d, 'book.json');
        const marked = song || book;
        // An unmarked folder with a song folder somewhere below it is a container holding loose files (shown as unfiled), not a song
        if (!marked && withCandidateBelow.has(d.path)) continue;
        const holder = underRoot(d.path);
        if (holder && holder.kind !== 'book') continue;       // a folder inside a song is the song's own (flagged below); only a book holds songs
        if (holder && holder.kind === 'book' && !marked && !hasContent(d)) continue;
        roots.set(d.path, { path: d.path, kind: song && book ? 'both-markers' : book ? 'book' : 'song', marked, files: [], flags: [], parentBook: holder?.kind === 'book' ? holder.path : null });
    }
    const ownerOf = (path) => { for (let p = parentOf(path); p; p = parentOf(p)) { const r = roots.get(p); if (r) return r; } return null; };
    const unfiled = [];
    for (const entry of files) {
        const owner = ownerOf(entry.path);
        if (owner) owner.files.push(entry); else unfiled.push({ path: entry.path, size: entry.size, dir: parentOf(entry.path) });
    }

    // ---- 4. what is in each root, flags, fingerprint, scores to hash
    const prev = state?.songs || {};
    const hashes = { ...(state?.hashes || {}) };
    const liveHashKeys = new Set();
    const list = [...roots.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
    const byFold = new Map();
    for (const r of list) { const k = foldName(r.path); (byFold.get(k) || byFold.set(k, []).get(k)).push(r); }
    for (const r of list) {
        const prefix = `${r.path}/`;
        const tabs = new Map();      // top-level dir name -> { dir, score, sync }
        const groups = new Map();    // top-level dir name -> { dir, stemsJson, audio }
        const scoreAndStems = new Set();
        const stemDirOf = (top) => {   // the folder when it is a plain candidate for a stem group (stems.json, not a song, book or pack)
            if (r.kind !== 'song' || top.toLowerCase() === 'sync') return null;
            const d = dirs.get(`${r.path}/${top}`);
            return d && !isPackDir(d) && !isSyncDir(d) && !hasFile(d, 'song.json') && !hasFile(d, 'book.json') && hasFile(d, 'stems.json') ? d : null;
        };
        const stemGroupOf = (top) => {
            const d = stemDirOf(top);
            if (!d) return null;
            if (d.files.some((f) => kind(f.name) === 'score')) { scoreAndStems.add(top); return null; }
            return d;
        };
        const tabFolderOf = (top) => {
            if (r.kind !== 'song' || top.toLowerCase() === 'sync') return null;
            const d = dirs.get(`${r.path}/${top}`);
            if (!d || isPackDir(d) || isSyncDir(d) || hasFile(d, 'song.json') || hasFile(d, 'book.json') || hasFile(d, 'stems.json')) return null;
            return d.files.filter((f) => kind(f.name) === 'score').length === 1 ? d : null;
        };
        r.parts = { songJson: false, bookJson: false, mpak: [], scores: [], pdfs: [], audio: [], packDirs: [], sync: [], other: [], tabFolders: [], stemGroups: [] };
        const nested = new Set(), packDirs = new Set();
        for (const f of r.files) {
            const rel = f.path.slice(prefix.length);
            f.rel = rel;
            const slash = rel.indexOf('/');
            if (slash < 0) {
                const k = kind(rel);
                if (k === 'song.json') r.parts.songJson = true;
                else if (k === 'book.json') r.parts.bookJson = true;
                else if (k === 'mpak') r.parts.mpak.push(rel);
                else if (k === 'score') (r.kind === 'book' && extOf(rel) === 'pdf' ? r.parts.pdfs : r.parts.scores).push(rel);   // a book's PDFs are the book's, not tabs
                else if (k === 'audio') r.parts.audio.push(rel);
                else r.parts.other.push(rel);
                continue;
            }
            const top = rel.slice(0, slash);
            if (stemGroupOf(top)) {
                const g = groups.get(top) || groups.set(top, { dir: top, stemsJson: null, audio: [] }).get(top);
                const rest = rel.slice(slash + 1);
                if (rest.includes('/')) { nested.add(`${top}/${rest.slice(0, rest.indexOf('/'))}`); r.parts.other.push(rel); }
                else if (rest.toLowerCase() === 'stems.json') g.stemsJson = rel;
                else if (kind(rest) === 'audio') g.audio.push(rel);
                else r.parts.other.push(rel);
                continue;
            }
            if (tabFolderOf(top)) {
                const tab = tabs.get(top) || tabs.set(top, { dir: top, score: null, sync: [] }).get(top);
                const rest = rel.slice(slash + 1), inner = rest.indexOf('/');
                if (inner < 0) { if (kind(rest) === 'score') tab.score = rel; else r.parts.other.push(rel); continue; }
                const sub = dirs.get(`${r.path}/${top}/${rest.slice(0, inner)}`);
                if (sub && isSyncDir(sub) && rest.indexOf('/', inner + 1) < 0) tab.sync.push(rel);
                else { nested.add(`${top}/${rest.slice(0, inner)}`); r.parts.other.push(rel); }
                continue;
            }
            const d = dirs.get(`${r.path}/${top}`);
            if (d && isSyncDir(d) && top === baseOf(d.path) && rel.indexOf('/', slash + 1) < 0) r.parts.sync.push(rel);
            else if (d && isPackDir(d)) packDirs.add(top);
            else { nested.add(top); r.parts.other.push(rel); }
        }
        r.parts.packDirs = [...packDirs].sort();
        for (const k of Object.keys(r.parts)) if (Array.isArray(r.parts[k])) r.parts[k].sort();
        r.parts.stemGroups = [...groups.values()].sort((a, b) => (a.dir < b.dir ? -1 : 1)).map((g) => ({ ...g, audio: g.audio.sort() }));
        r.parts.tabFolders = [...tabs.values()].sort((a, b) => (a.dir < b.dir ? -1 : 1)).map((t) => ({ ...t, sync: t.sync.sort() }));
        if (r.kind === 'both-markers') r.flags.push({ code: 'both-markers' });
        for (const dir of [...nested].sort()) r.flags.push({ code: 'nested-folder', dir });
        for (const dir of [...scoreAndStems].sort()) r.flags.push({ code: 'stem-group-and-score', dir });
        const nameIssues = [];
        for (const seg of r.path.split('/')) { const p = layoutNameProblems(seg, { kind: 'folder' }); if (p.length) nameIssues.push({ name: seg, problems: p }); }
        for (const t of [...r.parts.tabFolders, ...r.parts.stemGroups]) { const p = layoutNameProblems(t.dir, { kind: 'folder' }); if (p.length) nameIssues.push({ name: t.dir, problems: p }); }
        for (const f of r.files) { const p = layoutNameProblems(baseOf(f.path), { kind: 'file' }); if (p.length) nameIssues.push({ name: f.rel, problems: p }); }
        if (nameIssues.length) r.flags.push({ code: 'name-problem', names: nameIssues });

        const twins = byFold.get(foldName(r.path));
        r.hidden = false;
        if (twins.length > 1) {
            const order = twins.map((t) => t.path).sort();   // code point order, the same on every device
            r.flags.push({ code: 'case-twin', paths: order, shown: order[0] });
            if (r.path !== order[0]) r.hidden = true;
        }
        r.fingerprint = listingFingerprint(r.files);
        const before = prev[r.path];
        r.changed = !before || before.fingerprint !== r.fingerprint;
        // Loose scores are hashed once per path+size+version; a book's PDF is not (it can be large; hashed on first open of a slice).
        // A book may hold song-like files (scores, audio, packs, sync/) besides its PDFs and book.json: they are classified as for a song.
        r.scoreHashes = {};
        if (r.kind === 'song' || r.kind === 'book') {
            for (const rel of [...r.parts.scores, ...r.parts.tabFolders.map((t) => t.score).filter(Boolean)]) {
                const f = r.files.find((x) => x.rel === rel);
                const key = hashKey(f);
                liveHashKeys.add(key);
                if (!hashes[key] && hashFile) hashes[key] = await hashFile(f.path, f);
                if (hashes[key]) r.scoreHashes[rel] = hashes[key];
            }
        }
    }
    for (const key of Object.keys(hashes)) if (!liveHashKeys.has(key)) delete hashes[key];

    // ---- 5. outside renames: a folder gone and one appeared with the same relative names and sizes
    const signature = (fileList) => fileList.map((f) => `${f.rel ?? f}\u0000${f.size}`).sort().join('\u0001');
    const currentPaths = new Set(list.map((r) => r.path));
    const vanished = Object.keys(prev).filter((p) => !currentPaths.has(p));
    const appeared = list.filter((r) => !prev[r.path]);
    const bySig = (items, sigOf) => { const m = new Map(); for (const it of items) { const s = sigOf(it); if (s === null) continue; (m.get(s) || m.set(s, []).get(s)).push(it); } return m; };
    const prevSig = (p) => { const f = prev[p].files; return f.length && f.reduce((n, x) => n + x[1], 0) > 0 ? signature(f.map(([rel, size]) => ({ rel, size }))) : null; };
    const curSig = (r) => (r.files.length && r.files.reduce((n, x) => n + x.size, 0) > 0 ? signature(r.files) : null);
    const gone = bySig(vanished, prevSig), came = bySig(appeared, curSig);
    const renames = [];
    for (const [sig, from] of gone) {
        const to = came.get(sig);
        // exactly one on each side: two candidates is a copy or an ambiguity, not a rename
        if (to && from.length === 1 && to.length === 1) renames.push({ from: from[0], to: to[0].path });
    }
    renames.sort((a, b) => (a.from < b.from ? -1 : 1));
    const renamedFrom = new Set(renames.map((r) => r.from)), renamedTo = new Set(renames.map((r) => r.to));
    const removed = vanished.filter((p) => !renamedFrom.has(p)).sort();
    const added = appeared.map((r) => r.path).filter((p) => !renamedTo.has(p));

    for (const group of byFold.values()) if (group.length > 1) issues.push({ code: 'case-twin', paths: group.map((r) => r.path).sort() });
    for (const u of unreadable) issues.push({ code: 'unreadable-name', ...u });

    const nextSongs = Object.fromEntries(list.map((r) => [r.path, { fingerprint: r.fingerprint, kind: r.kind, files: r.files.map((f) => [f.rel, f.size]) }]));
    const caps = store.capabilities || {};
    const view = (r) => ({
        path: r.path, kind: r.kind, marked: r.marked, hidden: r.hidden, changed: r.changed, fingerprint: r.fingerprint, parentBook: r.parentBook,
        files: r.files.map(({ path, rel, size, version, modifiedTime }) => ({ path, rel, size, version, modifiedTime })), parts: r.parts, flags: r.flags, scoreHashes: r.scoreHashes,
    });
    return {
        roots: list.map(view),
        songs: list.filter((r) => r.kind === 'song').map((r) => r.path),
        books: list.filter((r) => r.kind === 'book').map((r) => r.path),
        unfiled, issues, renames, added, removed,
        changed: list.filter((r) => r.changed).map((r) => r.path),
        counts: {
            songs: list.filter((r) => r.kind === 'song').length, books: list.filter((r) => r.kind === 'book').length,
            flagged: list.filter((r) => r.flags.length).length, unchanged: list.filter((r) => !r.changed).length,
            unfiled: unfiled.length, unreadable: unreadable.length, reservedFiles, rootFiles, invisible,
        },
        // How the next steps should read a pack: a range for its tail where the store has range reads, the whole file otherwise.
        readPlan: { packTail: caps[CAPABILITIES.rangeRead] ? 'range' : 'whole', cheapList: !!caps[CAPABILITIES.cheapList], usedFeed: !full },
        fullListing: full, feedChanges: full ? null : changes,
        state: { table, token, songs: nextSongs, hashes },
    };
}
