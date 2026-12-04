// storage/bulkRemove.js
// "Delete all tabs" (a song, an album or an artist, whose songs stay in the library) and "Delete album" / "Delete artist" of the folder library, over a store.
// The caller (folderLibrary.js) passes the song and book views and roots of its last read. A plan writes nothing; running one needs `confirmed: true`.
//
// Delete all tabs, per song: everything that is the tab goes, its recordings (audio files, videos, stems) with its scores and mappings. song.json is written
// FIRST (a folder with song.json stays a song once its files are gone) and loses its tabs, recordings, picks and mapping entries; then the files go: loose
// scores, audio, packs (deleted whole, never written), tab folder scores, stem group folders and mapping files. Other files (pictures, notes) stay. A page range
// of a book loses its tab entry. A book goes whole; one that holds songs made from its pages keeps its folder and loses its PDFs and media, so those songs stay.
import { updateSongJson } from './songJson.js';
import { planFolderDelete, runFolderDelete, isInside } from './pathMove.js';

/** The book roots and the song paths a request covers: the songs asked for and, for the books, the songs made from their pages. */
function scope(roots, { songs = [], books = [] }) {
    const bookRoots = roots.filter((r) => r.kind === 'book' && books.includes(r.path));
    const slices = new Map(bookRoots.map((b) => [b.path, roots.filter((r) => r.kind === 'song' && r.parentBook === b.path).map((r) => r.path)]));
    return { bookRoots, slices, songs: [...new Set(songs)] };
}

/** The files (relative to the folder) that removing every tab of a song takes, out of `rels`, the files of its folder. Pure. */
export function songTabFiles(view, parts, rels) {
    const files = new Set([...(parts.mpak || []), ...(parts.scores || []), ...(parts.audio || []), ...(parts.sync || [])]);
    for (const t of parts.tabFolders || []) for (const f of [t.score, ...(t.sync || [])]) if (f) files.add(f);
    for (const g of parts.stemGroups || []) for (const r of rels) if (r.startsWith(`${g.dir}/`)) files.add(r);
    // audio song.json names in a folder of its own; a pack's source names a file inside the pack
    for (const rec of view.recordings || []) {
        if (!rec.origins.some((o) => o.kind === 'song.json')) continue;
        for (const s of rec.sources) if (s.type === 'file' && s.path && !s.key.startsWith('pf:')) files.add(s.path);
    }
    return rels.filter((r) => files.has(r));
}

/** Takes every tab and recording out of a song.json draft and returns the mapping files it named. */
export function dropTabs(doc) {
    const mappings = (doc.sync || []).map((e) => e?.file).filter((f) => typeof f === 'string');
    Object.assign(doc, { tabs: {}, recordings: [], sync: [], removed: [] });
    delete doc.defaultTab;
    delete doc.selected;
    return mappings;
}

const recordingCount = (view) => (view?.recordings || []).filter((r) => !r.alternateSyncOf).length;
const hasMedia = (root) => !!(root?.parts.audio.length || root?.parts.stemGroups.length || root?.parts.mpak.length);
const hasSomething = (view, root) => !!view && (view.scores?.length > 0 || recordingCount(view) > 0 || hasMedia(root));

/** { mode: 'tabs' | 'all', songs: [path], books: [path] } as a plan with counts: { ok, mode, songs, books, tabs, bookCount, files, bytes }. Writes nothing. */
export async function planBulkRemove(store, { roots, views }, { mode, songs = [], books = [] }) {
    const s = scope(roots, { songs, books });
    const out = { ok: false, mode, songs: s.songs, books: s.bookRoots.map((b) => b.path), tabs: 0, recordings: 0, bookCount: s.bookRoots.length, files: 0, bytes: 0 };
    const rootOf = new Map(roots.map((r) => [r.path, r]));
    if (mode === 'tabs') {
        for (const list of s.slices.values()) for (const p of list) if (!out.songs.includes(p)) out.songs.push(p);
        out.songs = out.songs.filter((p) => hasSomething(views.get(p), rootOf.get(p)));
        // a book kept for its songs has nothing left to lose once its PDFs and media are gone
        out.books = out.books.filter((b) => !s.slices.get(b).length || rootOf.get(b).parts.pdfs?.length || hasSomething(views.get(b), rootOf.get(b)));
        out.bookCount = out.books.length;
        out.tabs = out.songs.reduce((n, p) => n + views.get(p).scores.length, 0);
        out.recordings = [...out.songs, ...out.books].reduce((n, p) => n + recordingCount(views.get(p)), 0);
        out.ok = out.songs.length > 0 || out.bookCount > 0;
        return out;
    }
    // 'all': a book goes with the songs made from its pages only when every one of them is asked for; otherwise it stays
    out.books = out.books.filter((b) => s.slices.get(b).every((p) => s.songs.includes(p)));
    out.bookCount = out.books.length;
    for (const path of [...out.books, ...out.songs.filter((p) => !out.books.some((b) => isInside(p, b)))]) {
        const files = await store.list(`${path}/`);
        out.files += files.length;
        out.bytes += files.reduce((n, f) => n + (f.size ?? 0), 0);
    }
    out.ok = out.songs.length > 0 || out.bookCount > 0;
    return out;
}

async function removeSongTabs(store, view, root) {
    const prefix = `${view.path}/`;
    // the folder's own files: a book's listing also holds the files of the songs made from its pages
    const own = new Set(root.files.map((f) => f.rel));
    const entries = new Map((await store.list(prefix)).map((e) => [e.path.slice(prefix.length), e]).filter(([rel]) => own.has(rel)));
    let mappings = [];
    // a book has no song.json unless something was added to it
    if (root.kind !== 'book' || root.parts.songJson) await updateSongJson(store, view.path, (doc) => { mappings = dropTabs(doc); });
    const files = new Set([...songTabFiles(view, root.parts, [...entries.keys()]), ...mappings, ...(root.parts.pdfs || [])]);
    for (const rel of files) {
        const e = entries.get(rel);
        if (e) await store.delete(e.path, { ifVersion: e.version });
    }
}

async function removeBookTabs(store, { roots, views }, path) {
    if (roots.some((r) => r.kind === 'song' && r.parentBook === path)) return removeSongTabs(store, views.get(path), roots.find((r) => r.path === path));
    const out = await runFolderDelete(store, planFolderDelete({ files: await store.list(`${path}/`), roots, path, book: true }), { confirmed: true });
    if (!out.ok) throw new Error(out.reason);
}

/**
 * Applies a plan from planBulkRemove, only with `confirmed: true`. Each song and book is tried on its own, so one that fails (a file changed meanwhile, a song.json
 * from a newer version) is reported and the rest go on. Returns { ok, done: [path], failed: [{ path, error }] }.
 */
export async function runBulkRemove(store, { roots, views }, plan, { confirmed = false } = {}) {
    if (confirmed !== true || !plan?.ok) return { ok: false, done: [], failed: [] };
    const done = [], failed = [];
    const each = async (path, work) => { try { await work(); done.push(path); } catch (err) { failed.push({ path, error: err?.message || String(err) }); } };
    if (plan.mode === 'tabs') {
        for (const p of plan.songs) await each(p, () => removeSongTabs(store, views.get(p), roots.find((r) => r.path === p)));
        // a book stays while a song of it still has its tab to lose
        for (const b of plan.books) if (!failed.some((f) => isInside(f.path, b))) await each(b, () => removeBookTabs(store, { roots, views }, b));
    } else {
        const remove = async (path, book) => {
            const out = await runFolderDelete(store, planFolderDelete({ files: await store.list(`${path}/`), roots, path, book }), { confirmed: true });
            if (!out.ok) throw new Error(out.reason);
        };
        for (const b of plan.books) await each(b, () => remove(b, true));
        for (const p of plan.songs) if (!plan.books.some((b) => isInside(p, b))) await each(p, () => remove(p, false));
    }
    return { ok: failed.length === 0, done, failed };
}
