// storage/pathMove.js
// The confirmed writer of the folder library's renames, moves and deletes (plan: song-folder-library-plan.md, "Renames", "Decided 2026-11-24 (library writes 2)": edit metadata,
// move and delete of a path song are renames and moves in the tree). Flag-gated by its only caller (folderLibrary.js); nothing here reads the flag.
//   PLAN   `planFolderMove` and `planFolderDelete` are pure over a file list: they say which files move where, what is in the way and what will be refused. Nothing is written.
//   WRITE  `runFolderMove` and `runFolderDelete` apply a plan only with `confirmed: true`, re-check every source file's version first, never overwrite a path, and stop at the
//          first failure. A move is moveFile per file (copy, verify, then delete the source, or the store's own atomic move); a failed move puts back what it moved.
//   REFS   pure rewrites of the references that name a path: setlist entries, recents entries, device-local keys, an artist's pin, kept (ignored) file records.
// The id of a song is its path, so a rename changes the id of everything keyed to it. Song pins (`pinned` in song.json), mappings, stems.json and song.json recordings are relative
// to the song folder and move with it, so they need no rewrite.
import { moveFile, ConflictError } from './contract.js';
import { layoutNameProblems, cleanLayoutName, foldName } from './layoutNames.js';
import { recordDeletion } from './libraryTombstones.js';
import { deleteRecord, tombstoneFileStem } from './libraryRecords.js';

const RESERVED_TOP = new Set(['_library']);
const CUSTOM = 'Custom Music';
const segs = (p) => String(p).split('/');
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

/** True when `path` is `folder` or inside it (whole segments, folded like the stores fold names). */
export const isInside = (path, folder) => {
    const a = foldName(path), b = foldName(folder);
    return a === b || a.startsWith(`${b}/`);
};

/** `path` with the leading folder `from` replaced by `to`; null when `path` is not inside `from`. */
export function rewritePath(path, from, to) {
    if (typeof path !== 'string' || !isInside(path, from)) return null;
    return `${to}${path.slice(from.length)}`;
}

/** What a folder is in the tree by its depth: 'artist', 'album' or 'song' (Custom Music has no artist level of its own). */
export const folderLevel = (path) => ['artist', 'album', 'song'][Math.min(segs(path).length, 3) - 1];

/** The names of a target made of `parts` (artist, album, title), each cleaned to a valid folder name. An empty album is "Unknown Album" (not for Custom Music). */
export function targetPath({ artist, album, title, folder = null }) {
    const clean = (s, fallback) => cleanLayoutName(s, { kind: 'folder', fallback });
    if (artist === CUSTOM) return [CUSTOM, ...(folder ? segs(folder).map((s) => clean(s, 'Untitled')) : []), clean(title, 'Untitled')].join('/');
    return [clean(artist, 'Unknown Artist'), clean(album || 'Unknown Album', 'Unknown Album'), clean(title, 'Untitled')].join('/');
}

/**
 * Plans moving the folder `from` to `to` (both full folder paths of the same level: a song, an album or an artist).
 * @param files   entries under `from/`: [{ path, size, version }] (a fresh listing of the store)
 * @param known   every path in the library (strings, may be stale): used only to spot what is in the way of `to`
 * @param roots   [{ path, kind }] of the song and book folders under `from` (from the last read)
 * @returns { ok, problems: [code], from, to, level, files: [{ from, to, size, version }], songs: [path], bytes, count }
 * `to` is adjusted to the spelling of folders that already exist (a typed "pink floyd" joins "Pink Floyd").
 */
export function planFolderMove({ files, known = [], roots = [], from, to, books = false }) {
    // books: true lets a book folder move (on its own, or inside an album that moves): its slices move inside it, and an album song names its PDF by sha256, never by path
    const problems = [];
    const fromSegs = segs(from);
    let toSegs = segs(String(to ?? '').replace(/\/+$/, ''));
    const level = folderLevel(from);
    const sourceFiles = (files || []).filter((f) => isInside(f.path, from));
    const sourceSet = new Set(sourceFiles.map((f) => f.path));
    const others = [...new Set([...(known || []), ...(files || []).map((f) => f.path)])].filter((p) => !sourceSet.has(p));

    if (!sourceFiles.length) problems.push('nothing-there');
    if (RESERVED_TOP.has(foldName(fromSegs[0])) || RESERVED_TOP.has(foldName(toSegs[0]))) problems.push('reserved');
    const custom = foldName(fromSegs[0]) === foldName(CUSTOM);
    const depthOk = custom ? toSegs.length >= 2 && foldName(toSegs[0]) === foldName(CUSTOM) : toSegs.length === fromSegs.length;
    if (!depthOk) problems.push('depth');
    for (const s of toSegs) for (const code of layoutNameProblems(s, { kind: 'folder' })) if (!problems.includes(`name:${code}`)) problems.push(`name:${code}`);

    if (!problems.length) {
        // Adopt the spelling of an existing ancestor folder, so a case or Unicode variant never makes a twin.
        for (let i = 0; i < toSegs.length - 1; i++) {
            const prefix = toSegs.slice(0, i + 1).join('/');
            const hit = others.find((p) => foldName(p).startsWith(`${foldName(prefix)}/`));
            if (hit) toSegs = [...segs(hit).slice(0, i + 1), ...toSegs.slice(i + 1)];
        }
    }
    const target = toSegs.join('/');
    if (!problems.length) {
        if (target === from) problems.push('same-path');
        else if (isInside(target, from) && foldName(target) !== foldName(from)) problems.push('into-itself');
        for (let i = 1; i < toSegs.length; i++) {
            const anc = toSegs.slice(0, i).join('/');
            if (others.some((p) => foldName(p) === foldName(anc))) { problems.push('parent-is-file'); break; }
        }
        if (others.some((p) => isInside(p, target))) problems.push('exists');
    }
    const bookRoot = roots.find((r) => isInside(r.path, from) && r.kind !== 'song');
    if (bookRoot && !books) problems.push('book');
    const unique = [...new Set(problems)];
    const moves = sourceFiles.map((f) => ({ from: f.path, to: `${target}${f.path.slice(from.length)}`, size: f.size ?? 0, version: f.version }));
    return {
        ok: unique.length === 0, problems: unique, from, to: target, level, files: unique.length ? [] : moves,
        songs: roots.filter((r) => isInside(r.path, from) && r.kind === 'song').map((r) => r.path),
        bytes: moves.reduce((n, m) => n + m.size, 0), count: moves.length,
    };
}

/**
 * Plans deleting ONE song folder with everything in it. Refuses a folder that is not a song, a book, or a folder that holds another song or book (those are deleted one at a time).
 * @returns { ok, problems, path, files: [{ path, size, version }] (song.json last), count, bytes, packs: n }
 */
export function planFolderDelete({ files, roots = [], path, book = false }) {
    // book: true removes a book folder with its slices (decided 2026-11-28: the confirm lists them); any other song inside it still stops the plan
    const problems = [];
    const mine = roots.find((r) => foldName(r.path) === foldName(path));
    const list = (files || []).filter((f) => isInside(f.path, path));
    if (!list.length) problems.push('nothing-there');
    if (!mine) problems.push('not-a-song'); else if (mine.kind !== (book ? 'book' : 'song')) problems.push(book ? 'not-a-book' : 'book');
    const inner = roots.filter((r) => foldName(r.path) !== foldName(path) && isInside(r.path, path));
    const slices = book ? inner.filter((r) => r.parentBook && foldName(r.parentBook) === foldName(path)) : [];
    if (inner.length > slices.length) problems.push('holds-other-songs');
    if (RESERVED_TOP.has(foldName(segs(path)[0]))) problems.push('reserved');
    const marker = (p) => Number(baseName(p) === 'song.json' || baseName(p) === 'book.json') + Number(baseName(p) === 'book.json');   // song.json files last, book.json very last
    const ordered = [...list].sort((a, b) => marker(a.path) - marker(b.path) || (a.path < b.path ? -1 : 1));
    const unique = [...new Set(problems)];
    return {
        ok: unique.length === 0, problems: unique, path, files: unique.length ? [] : ordered.map((f) => ({ path: f.path, size: f.size ?? 0, version: f.version })),
        count: list.length, bytes: list.reduce((n, f) => n + (f.size ?? 0), 0), packs: list.filter((f) => /\.mpak$/i.test(f.path)).length,
        ...(book ? { slices: slices.map((r) => r.path).sort(), mappings: list.filter((f) => /\/sync\/[^/]+\.json$/i.test(f.path)).length } : {}),
    };
}

// ---- write: move -----------------------------------------------------------------------------------------------------------------

const failure = (err) => (err instanceof ConflictError ? { reason: 'changed' } : { reason: 'error', message: err?.message || String(err) });

/**
 * Applies a move plan. Refuses without `confirmed: true`. Every source file must still have the version the plan saw and no target may exist yet, checked for all files before the
 * first move. The files move one at a time with moveFile (a copy is verified before its source goes); the first failure stops the run and the files already moved are moved back.
 * Returns { ok: true, moved: [to] } or { ok: false, reason, moved, rolledBack: boolean, stuck: [path] } (stuck: files that could not be put back; they are under `to`).
 */
export async function runFolderMove(store, plan, { confirmed = false } = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed', moved: [] };
    if (!plan?.ok || !plan.files.length) return { ok: false, reason: 'plan', problems: plan?.problems || [], moved: [] };
    // A change of capitalization only: on a disk that ignores case the target "exists" already (it is the source), and moving file by file would keep the old
    // folder spelling. Every file goes to a temporary folder first, which empties and removes the old one, then to the new name.
    const caseOnly = foldName(plan.from) === foldName(plan.to);
    const temp = `${plan.from} (renaming)`;
    const tempOf = (f) => `${temp}${f.from.slice(plan.from.length)}`;
    for (const f of plan.files) {
        const cur = await store.stat(f.from);
        if (!cur || cur.version !== f.version) return { ok: false, reason: 'changed', path: f.from, moved: [] };
        const free = caseOnly ? tempOf(f) : f.to;
        if (await store.stat(free)) return { ok: false, reason: 'exists', path: free, moved: [] };
    }
    const done = [];
    const move = async (from, to, ifVersion) => {
        const { version } = await moveFile(store, from, to, { ifVersion });
        done.push({ from, to });
        return version;
    };
    let current = null;
    try {
        if (caseOnly) {
            const staged = [];
            for (const f of plan.files) { current = f; staged.push(await move(f.from, tempOf(f), f.version)); }
            for (const [i, f] of plan.files.entries()) { current = f; await move(tempOf(f), f.to, staged[i]); }
        } else {
            for (const f of plan.files) { current = f; await move(f.from, f.to, f.version); }
        }
    } catch (err) {
        const stuck = [];
        for (const m of [...done].reverse()) { try { await moveFile(store, m.to, m.from); } catch { stuck.push(m.to); } }
        return { ok: false, ...failure(err), path: current.from, moved: stuck.length ? stuck : [], rolledBack: stuck.length === 0, stuck };
    }
    return { ok: true, moved: plan.files.map((f) => f.to) };
}

// ---- write: delete ---------------------------------------------------------------------------------------------------------------

/**
 * Applies a delete plan for one song folder. Refuses without `confirmed: true`. The deletion is recorded as a tombstone first (a failed tombstone deletes nothing); each file is
 * deleted with the version the plan saw, song.json last so a half-deleted song still shows; a file changed since is kept. The first failure stops the run. When nothing was deleted
 * the tombstone is taken back. Returns { ok: true, deleted: [path] } or { ok: false, reason, deleted, kept }.
 */
export async function runFolderDelete(store, plan, { confirmed = false } = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed', deleted: [], kept: [] };
    if (!plan?.ok || !plan.files.length) return { ok: false, reason: 'plan', problems: plan?.problems || [], deleted: [], kept: [] };
    for (const f of plan.files) {
        const cur = await store.stat(f.path);
        if (cur && cur.version !== f.version) return { ok: false, reason: 'changed', path: f.path, deleted: [], kept: plan.files.map((x) => x.path) };
    }
    await recordDeletion(store, plan.path);
    const deleted = [];
    for (const f of plan.files) {
        try { await store.delete(f.path, { ifVersion: f.version }); deleted.push(f.path); } catch (err) {
            if (!deleted.length) await deleteRecord(store, 'tombstone', tombstoneFileStem(plan.path)).catch(() => {});
            return { ok: false, ...failure(err), path: f.path, deleted, kept: plan.files.map((x) => x.path).filter((p) => !deleted.includes(p)) };
        }
    }
    return { ok: true, deleted };
}

// ---- references ------------------------------------------------------------------------------------------------------------------

/** Rewrites the `path` of setlist or recents entries that are inside `from`. Mutates the document; returns how many entries changed. */
export function rewriteEntries(doc, from, to) {
    let n = 0;
    for (const e of doc?.entries || []) {
        const next = rewritePath(e.path, from, to);
        if (next !== null && next !== e.path) { e.path = next; n++; }
    }
    return n;
}

/** A device-local key (`folderlib~<encoded path>|...` or `resume_<path>`) with `from` replaced by `to`; null when the key does not name a path inside `from`. */
export function rewriteDeviceKey(key, from, to) {
    if (typeof key !== 'string') return null;
    if (key.startsWith('resume_')) { const p = rewritePath(key.slice('resume_'.length), from, to); return p === null ? null : `resume_${p}`; }
    const mark = 'folderlib~';
    const i = key.indexOf(mark);
    if (i < 0) return null;
    const m = /^([^|\s]*)/.exec(key.slice(i + mark.length));
    let enc;
    try { enc = decodeURIComponent(m[1]); } catch { return null; }
    const p = rewritePath(enc, from, to);
    return p === null ? null : `${key.slice(0, i + mark.length)}${encodeURIComponent(p)}${key.slice(i + mark.length + m[1].length)}`;
}
