// storage/bulkRemove.js
// "Delete all tabs" (a song, an album or an artist, whose songs stay in the library) and "Delete album" / "Delete artist" of the folder library, over a store.
// The caller (folderLibrary.js) passes the song and book views and roots of its last read. A plan writes nothing; running one needs `confirmed: true`.
//
// Delete all tabs, per song: song.json is written FIRST (a folder with song.json stays a song once its files are gone), then the files go: loose scores, a tab
// folder's score and mappings, the synth MIDI of a text or PDF tab, and the song-level mappings of the removed tabs. A score inside a pack is hidden through
// song.json `removed` (packs are never written; adding the file again unhides it, see songFolderAdd.js). A page range of a book loses its tab entry. Recordings,
// videos and stems stay. A book goes whole; one that holds songs made from its pages keeps its folder and loses only its PDFs, so those songs stay.
import { updateSongJson } from './songJson.js';
import { planFolderDelete, runFolderDelete, isInside } from './pathMove.js';

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

/** The book roots and the song paths a request covers: the songs asked for and, for the books, the songs made from their pages. */
function scope(roots, { songs = [], books = [] }) {
    const bookRoots = roots.filter((r) => r.kind === 'book' && books.includes(r.path));
    const slices = new Map(bookRoots.map((b) => [b.path, roots.filter((r) => r.kind === 'song' && r.parentBook === b.path).map((r) => r.path)]));
    return { bookRoots, slices, songs: [...new Set(songs)] };
}

/** What removing every tab of one song takes: the score keys, the pack scores to hide, and the files (relative to the song folder). Pure. */
export function songTabRemoval(view, rels) {
    const keys = new Set(), hide = new Set(), files = new Set();
    for (const s of view.scores || []) {
        for (const k of [s.sha256, s.folder, s.hash]) if (k) keys.add(k);
        for (const src of s.sources || []) {
            if (src.kind === 'loose') files.add(src.path);
            else if (src.kind === 'tab-folder') {
                files.add(src.path);
                for (const r of rels) if (r.startsWith(`${src.dir}/sync/`)) files.add(r);
            } else if (src.kind === 'pack' && s.sha256) hide.add(s.sha256);
        }
    }
    if (view.synthMidi) files.add(view.synthMidi);
    return { keys, hide: [...hide], files: [...files], count: (view.scores || []).length };
}

/** Takes the removed tabs out of a song.json draft and returns the song-level mapping files that went with them. */
export function dropTabs(doc, { keys, hide }) {
    for (const [key, entry] of Object.entries(doc.tabs || {})) if (keys.has(key) || (isObj(entry) && keys.has(entry.book))) delete doc.tabs[key];
    delete doc.defaultTab;
    const gone = (doc.sync || []).filter((e) => keys.has(e?.score));
    doc.sync = (doc.sync || []).filter((e) => !keys.has(e?.score));
    if (hide.length) doc.removed = [...new Set([...(doc.removed || []), ...hide])];
    return gone.map((e) => e.file).filter((f) => typeof f === 'string' && !doc.sync.some((e) => e?.file === f));
}

/** { mode: 'tabs' | 'all', songs: [path], books: [path] } as a plan with counts: { ok, mode, songs, books, tabs, bookCount, files, bytes }. Writes nothing. */
export async function planBulkRemove(store, { roots, views }, { mode, songs = [], books = [] }) {
    const s = scope(roots, { songs, books });
    const out = { ok: false, mode, songs: s.songs, books: s.bookRoots.map((b) => b.path), tabs: 0, bookCount: s.bookRoots.length, files: 0, bytes: 0 };
    if (mode === 'tabs') {
        for (const list of s.slices.values()) for (const p of list) if (!out.songs.includes(p)) out.songs.push(p);
        out.songs = out.songs.filter((p) => views.get(p)?.scores?.length);
        out.tabs = out.songs.reduce((n, p) => n + views.get(p).scores.length, 0);
        out.ok = out.tabs > 0 || out.bookCount > 0;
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

async function removeSongTabs(store, view) {
    const prefix = `${view.path}/`;
    const entries = new Map((await store.list(prefix)).map((e) => [e.path.slice(prefix.length), e]));
    const gone = songTabRemoval(view, [...entries.keys()]);
    let mappings = [];
    await updateSongJson(store, view.path, (doc) => { mappings = dropTabs(doc, gone); });
    for (const rel of new Set([...gone.files, ...mappings])) {
        const e = entries.get(rel);
        if (e) await store.delete(e.path, { ifVersion: e.version });
    }
}

async function removeBookTabs(store, roots, path) {
    const files = await store.list(`${path}/`);
    if (roots.some((r) => r.kind === 'song' && r.parentBook === path)) {
        for (const f of files) if (/\.pdf$/i.test(f.path) && !f.path.slice(path.length + 1).includes('/')) await store.delete(f.path, { ifVersion: f.version });
        return;
    }
    const out = await runFolderDelete(store, planFolderDelete({ files, roots, path, book: true }), { confirmed: true });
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
        for (const p of plan.songs) await each(p, () => removeSongTabs(store, views.get(p)));
        // a book stays while a song of it still has its tab to lose
        for (const b of plan.books) if (!failed.some((f) => isInside(f.path, b))) await each(b, () => removeBookTabs(store, roots, b));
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
