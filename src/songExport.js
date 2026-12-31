// songExport.js
// The page's side of the export of a library song as .mpak. The pack is made by Rust (build/tauri/library-read, export.rs), the only
// exporter there is: in the app by a command, for a browser on web access by the computer (web-core's host.rs). The page adds the one
// thing only it knows, the bars a score plays (alphaTab), for a recording mapped by a list of bar times.
//
// Rust reads a library folder. A library it cannot read in place (one on a server, or one the app keeps in the browser's own storage)
// is first brought down through the store, one song at a time, into a folder of the app's cache.
import { nativePlaceOf } from './libraryReadNative.js';
import { extractPlayedBarsFromFile } from './urlImport/attachSync.js';

// A sync map that is, or may be (a stub: its points are still in the pack), a list of bar times
const mayHoldBarTimes = (view) => (view.recordings || []).some((r) => (r.syncs || []).some(({ data }) => data?.anchorType === 'bar' && (data.stub === 1 || typeof data.points?.[0] === 'number')));

const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** The bars played by the scores that lists of bar times are for, by score sha256. `barScores(views)` gives those scores. */
export async function playedBarsOf(views, barScores, readPlayedBars = extractPlayedBarsFromFile) {
    const out = {};
    const candidates = views.filter(mayHoldBarTimes);
    if (!candidates.length) return out;
    for (const { sha256, data } of await barScores(candidates)) out[sha256] = await readPlayedBars(fromBase64(data));
    return out;
}

/** The files of the library an export of `view` can read: its scores, its audio, every pack in its folder (sync points, the rig) and its own rig. */
function filesOf(view, there) {
    const wanted = new Set();
    const own = (rel) => { if (rel) wanted.add(`${view.path}/${rel}`); };
    for (const score of view.scores || []) for (const src of score.sources || []) {
        if (src.kind === 'book') { if (src.pdf) wanted.add(`${src.book}/${src.pdf}`); }
        else own(src.kind === 'pack' ? src.pack : src.path);
    }
    for (const rec of view.recordings || []) {
        for (const src of [rec, ...(rec.stems || [])].flatMap((x) => x.sources || [])) if (src.type === 'file') own(src.path);
    }
    own('rig.mrig');
    for (const path of there) if (path.toLowerCase().endsWith('.mpak')) wanted.add(path);
    // what is not in the song's folder (a book's PDF) is asked for without being listed
    return [...wanted].filter((path) => there.has(path) || !path.startsWith(`${view.path}/`));
}

/** Copies those files from `store` into `root`, all asked for at once, so one notice counts a server library's download. */
async function copySong(store, view, fs, root) {
    const there = new Set((await store.list(`${view.path}/`)).map((e) => e.path));
    await fs.mkdir(root, { recursive: true });
    await Promise.all(filesOf(view, there).map(async (path) => {
        try {
            const bytes = await store.read(path);
            await fs.mkdir(`${root}/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true });
            await fs.writeFile(`${root}/${path}`, bytes);
        } catch (err) { console.warn(`[export] ${path} could not be read`, err); }   // the pack says what it could not hold
    }));
}

/**
 * The pack of one song.
 * @param store  the library store
 * @param view   the song's view (folderLibrary.getSong)
 * @param o.place  the store's `libraryPlace`; o.rig false leaves the guitar rig out
 * Resolves { blob, filename, warnings: [{ code, ... }] }, or null outside the app and web access (there is no library there).
 * Throws when no pack can be made (a pack needs a score that can be read).
 */
export async function exportSong(store, view, { place, rig = true, now = Date.now(), readPlayedBars } = {}) {
    const remote = globalThis.window?.__MT_REMOTE__;   // web access: the computer makes it
    if (remote) {
        const playedBars = await playedBarsOf([view], remote.barScores, readPlayedBars);
        const made = await remote.exportSong({ view, playedBars, rig, nowMs: now });
        return { blob: new Blob([made.bytes], { type: 'application/vnd.mpak+zip' }), filename: made.filename, warnings: made.warnings };
    }
    const tauri = globalThis.window?.__TAURI__;
    if (!tauri?.core?.invoke) return null;
    const { core, fs, path } = tauri;
    const dir = `${String(await path.appCacheDir()).replace(/[\\/]+$/, '')}/song-export/${crypto.randomUUID()}`;
    try {
        let from = nativePlaceOf(place);
        if (!from) {
            await copySong(store, view, fs, `${dir}/library`);
            from = { kind: 'path', root: `${dir}/library`, stubs: false };
        }
        const playedBars = await playedBarsOf([view], (views) => core.invoke('bulk_export_bar_scores', { place: from, views }), readPlayedBars);
        const made = await core.invoke('export_song_pack', { place: from, view, playedBars, rig, dir: `${dir}/pack`, nowMs: now });
        const bytes = await fs.readFile(made.path);
        return { blob: new Blob([bytes], { type: 'application/vnd.mpak+zip' }), filename: made.filename, warnings: made.warnings };
    } catch (err) {
        throw err instanceof Error ? err : new Error(String(err));   // a command refuses with a string
    } finally {
        await fs.remove(dir, { recursive: true }).catch(() => {});
    }
}

/**
 * Bulk export where the app's own bulk command cannot read the library (bulkExportTree.js): one pack per song view, each handed to
 * `sink({ name, filename, blob, path })` as it is made and not kept, so a large library is never all in memory.
 * A song that cannot be exported is listed in `failed` with its reason and the rest carry on. Books are not songs and are listed in `skipped`.
 * Resolves { exported, failed: [{ path, reason }], skipped: [{ path, reason }], warnings: [{ path, code, ... }] }.
 */
export async function exportEachSong(store, views, { sink, onProgress = () => {}, ...options } = {}) {
    const out = { exported: 0, failed: [], skipped: [], warnings: [] };
    let n = 0;
    for (const view of views) {
        onProgress({ phase: 'export', current: ++n, total: views.length, name: view.path });
        if (view.kind === 'book') { out.skipped.push({ path: view.path, reason: 'a book is not a song' }); continue; }
        try {
            const made = await exportSong(store, view, options);
            if (!made) return null;
            await sink({ name: `${view.path}.mpak`, filename: made.filename, blob: made.blob, path: view.path });
            out.exported++;
            for (const w of made.warnings) out.warnings.push({ path: view.path, ...w });
        } catch (err) { out.failed.push({ path: view.path, reason: err.message }); }
    }
    return out;
}
