// storage/songJson.js
// Reads and writes the app's own small files in a song folder: song.json (and, through the same helpers, book.json and stems.json, see
// bookJson.js and stemsJson.js). Plan: "song.json" and "Books" in the song-folder plan. What the files hold, how they are checked, how two
// writers' changes are merged and the text written are the Rust's (libraryRules.js); here is the reading and writing on a store.
//
// Rules this file keeps:
// - A file the app cannot read (not JSON, another format, a newer version) is never overwritten: reading reports it, writing throws.
// - Unknown fields are kept as they are, so an older app does not drop what a newer one wrote. Entries that fail a check are
//   reported in `problems` and kept, never filtered out (filtering and then saving would delete what the user had).
// - Nothing here is written into an exported .mpak. song.json is outside the archive.
// - Writes use ifVersion. On a conflict the stored file is re-read and the intended change is merged onto it entry by entry.
import { ConflictError, StorageError, checkStorePath, readText, writeText } from './contract.js';
import { libraryRule } from './libraryRules.js';

export const SONG_FORMAT = 'majestictab_song';
export const SONG_VERSION = 1;
const SHA256 = /^[0-9a-f]{64}$/;

export class JsonDocError extends StorageError {}

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

/** JSON with sorted keys, for comparing two values. */
export function stableStringify(v) {
    if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
    if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
    return JSON.stringify(v) ?? 'null';
}
export const same = (a, b) => stableStringify(a) === stableStringify(b);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** A relative path inside the song folder: no leading slash, no "..", and a safe store path. Returns false for anything else. */
export function isInsideFolder(path) {
    if (typeof path !== 'string' || !path || path.startsWith('/')) return false;
    try { checkStorePath(path); return true; } catch { return false; }
}

export const newSongJson = () => ({ format: SONG_FORMAT, version: SONG_VERSION, tabs: {}, recordings: [], sync: [], removed: [], ignored: [] });

/**
 * Records portable file index entries ({ size, sha256 } for loose scores, { size, summary } for .mpak) on a song.json draft.
 * Pack summaries go in `index.packSummaries`, without sync points (the caller passes stubs: the read's `upkeep` has them, and libraryRules.js
 * `slimSummary` makes them).
 * The earlier `index.packs`, which carried every point, is removed. It had to be a new name: an older app would take a stub
 * for a broken sync map, and without its own key it reads the pack instead.
 */
export function putSongIndex(doc, { scores = [], packs = [] } = {}) {
    const legacy = isObj(doc.index) && doc.index.packs !== undefined;
    if (!scores.length && !packs.length && !legacy) return;
    const index = isObj(doc.index) ? doc.index : {};
    delete index.packs;
    if (scores.length) {
        const map = isObj(index.scores) ? index.scores : {};
        for (const s of scores) {
            if (s?.file && typeof s.size === 'number' && SHA256.test(s.sha256)) map[s.file] = { size: s.size, sha256: s.sha256 };
        }
        if (Object.keys(map).length) index.scores = map;
    }
    if (packs.length) {
        const map = isObj(index.packSummaries) ? index.packSummaries : {};
        for (const p of packs) {
            if (p?.file && typeof p.size === 'number' && isObj(p.summary)) map[p.file] = { size: p.size, summary: p.summary };
        }
        if (Object.keys(map).length) index.packSummaries = map;
    }
    if (Object.keys(index).length) doc.index = index; else delete doc.index;
}

// ---- reading and writing on a store ---------------------------------------------------------------------------------------

/** The check, merge and text of one of the three files (`song`, `book`, `stems`), for readFormatFile and saveFormatFile. */
export const formatOps = (kind) => ({
    parse: (text) => libraryRule('parse', { kind, text }),
    merge: (base, ours, theirs) => libraryRule('merge', { kind, base: base ?? null, ours, theirs }),
    serialize: (doc) => libraryRule('serialize', { kind, doc }).catch((err) => { throw new JsonDocError(err.message); }),   // a newer version is never written
});

/** What `readFormatFile` gives: { doc, problems, readOnly, version } or null when the file is absent. */
export async function readFormatFile(store, path, parse) {
    const entry = await store.stat(path);
    if (!entry) return null;
    // The version is taken BEFORE the bytes are read: a write landing between the stat and the read leaves old bytes with an old version,
    // so a save based on them conflicts and merges. A stat after the read would pair old bytes with the newer version and overwrite silently.
    const text = await readText(store, path);
    return { ...(await parse(text)), version: entry.version };
}

/**
 * Writes `next` (made from `base`, read at `baseVersion`) with ifVersion. On a conflict the stored file is read again and `next`
 * is merged onto it with `merge(base, next, stored)`; at most `attempts` tries. Refuses to replace a file that cannot be read.
 * Returns { doc, version, merged } where `merged` is true when another writer's change was folded in.
 */
export async function saveFormatFile(store, path, { base, baseVersion, next }, { parse, merge, serialize, attempts = 5 }) {
    let currentBase = base, ifVersion = baseVersion === undefined ? (base ? undefined : null) : baseVersion, doc = next, merged = false;
    for (let attempt = 0; ; attempt++) {
        try {
            const { version } = await writeText(store, path, await serialize(doc), ifVersion === undefined ? {} : { ifVersion });
            return { doc, version, merged };
        } catch (err) {
            if (!(err instanceof ConflictError) || attempt >= attempts - 1) throw err;
            const stored = await readFormatFile(store, path, parse);
            if (stored && (!stored.doc || stored.readOnly)) throw new JsonDocError(`${path} cannot be read by this version of the app, so it was not replaced`);
            if (!stored) { doc = next; ifVersion = null; continue; }
            doc = await merge(currentBase, doc, stored.doc);
            currentBase = stored.doc;
            ifVersion = stored.version;
            merged = true;
        }
    }
}

const SONG_OPS = formatOps('song');

/** song.json of a folder: { doc, problems, readOnly, version } or null when there is none. */
export const readSongJson = (store, folder) => readFormatFile(store, `${folder}/song.json`, SONG_OPS.parse);

/** Saves a song.json edit; see saveFormatFile. `base` null with `baseVersion` undefined means "create it, only if it does not exist". */
export function saveSongJson(store, folder, args) {
    return saveFormatFile(store, `${folder}/song.json`, args, SONG_OPS);
}

/**
 * Read, change, save. `change(doc)` gets a copy of the stored document (a new one when there is no file) and returns the new
 * document (or mutates and returns nothing). A file the app cannot read is never replaced.
 */
export async function updateSongJson(store, folder, change, { baseline } = {}) {
    // `baseline` ({ doc, version } or null for "there was no file") is what the caller saw when it opened the song: the write is based on it, so a change made since then is
    // found by ifVersion and merged entry by entry instead of being taken as the base.
    const stored = baseline !== undefined ? baseline : await readSongJson(store, folder);
    if (stored && (!stored.doc || stored.readOnly)) throw new JsonDocError(`${folder}/song.json cannot be read by this version of the app, so it was not changed`);
    const base = stored ? stored.doc : null;
    const draft = clone(base) || newSongJson();
    const next = change(draft) || draft;
    if (same(next, base)) return { doc: base, version: stored?.version ?? null, merged: false, unchanged: true };
    return saveSongJson(store, folder, { base, baseVersion: stored ? stored.version : null, next });
}
