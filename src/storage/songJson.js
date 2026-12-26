// storage/songJson.js
// Reads, checks, writes and merges the app's own small files in a song folder: song.json (and, through the same helpers, book.json,
// see bookJson.js). Plan: "song.json" and "Books" in the song-folder plan.
//
// Rules this file keeps:
// - A file the app cannot read (not JSON, another format, a newer version) is never overwritten: reading reports it, writing throws.
// - Unknown fields are kept as they are, so an older app does not drop what a newer one wrote. Entries that fail a check are
//   reported in `problems` and kept, never filtered out (filtering and then saving would delete what the user had).
// - Nothing here is written into an exported .mpak. song.json is outside the archive.
// - Writes use ifVersion. On a conflict the stored file is re-read and the intended change is merged onto it entry by entry
//   (three-way, against the document the change was made from): tabs, recordings, sync entries, removed and ignored are unioned (an
//   entry the caller deleted from its own copy stays deleted), and single values (defaultTab, selected.*, pinned, song fields)
//   take the caller's value only where the caller changed it, which is the later write.
import { ConflictError, StorageError, checkStorePath, readText, writeText } from './contract.js';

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
 * Shared reading of a format file: parses, checks the format and version. Returns { doc, problems, readOnly } where `doc` is null
 * when the file cannot be used at all, and `readOnly` is true for a newer version (read what is known, never write).
 */
export function parseFormatFile(text, format, version) {
    let raw;
    try { raw = JSON.parse(text); } catch { return { doc: null, problems: ['not-json'], readOnly: true }; }
    if (!isObj(raw)) return { doc: null, problems: ['not-an-object'], readOnly: true };
    if (raw.format !== format) return { doc: null, problems: ['wrong-format'], readOnly: true };
    const problems = [];
    let readOnly = false;
    if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) problems.push('bad-version');
    else if (raw.version > version) { problems.push('newer-version'); readOnly = true; }
    return { doc: raw, problems, readOnly };
}

/**
 * Parses song.json text. Missing sections read as empty. Returns { doc, problems, readOnly }. `doc` is the parsed object with the
 * known sections present (tabs {}, recordings [], sync [], removed [], ignored []) and every other field untouched.
 */
export function parseSongJson(text) {
    const parsed = parseFormatFile(text, SONG_FORMAT, SONG_VERSION);
    if (!parsed.doc) return parsed;
    const { doc, problems } = parsed;
    if (!isObj(doc.tabs)) { if (doc.tabs !== undefined) problems.push('tabs-not-an-object'); doc.tabs = {}; }
    for (const key of ['recordings', 'sync', 'removed', 'ignored']) {
        if (!Array.isArray(doc[key])) { if (doc[key] !== undefined) problems.push(`${key}-not-an-array`); doc[key] = []; }
    }
    if (doc.selected !== undefined && !isObj(doc.selected)) { problems.push('selected-not-an-object'); doc.selected = {}; }
    if (doc.song !== undefined && !isObj(doc.song)) { problems.push('song-not-an-object'); delete doc.song; }
    for (const key of Object.keys(doc.tabs)) {
        const known = SHA256.test(key) || /^file:[^/]+$/.test(key);   // a loose text tab is keyed by its name (`file:<name>`), see songFolderMerge.textTabId
        if (!known && !isObj(doc.tabs[key])) problems.push(`tab-entry-not-an-object:${key}`);
        else if (!known) problems.push(`tab-key-not-sha256:${key}`);
    }
    const ids = new Set();
    for (const rec of doc.recordings) {
        if (!isObj(rec) || typeof rec.id !== 'string' || !rec.id) { problems.push('recording-without-id'); continue; }
        if (ids.has(rec.id)) problems.push(`duplicate-recording-id:${rec.id}`);
        ids.add(rec.id);
        // SPEC section 9 and sync.schema.json allow only [A-Za-z0-9_-]{1,64} for a recording id; the plan's own example is "yt:abc123".
        // Not invented around: the id is kept as given and reported (see the layout file, spec conflict 1).
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(rec.id)) problems.push(`recording-id-not-spec-safe:${rec.id}`);
        for (const src of Array.isArray(rec.sources) ? rec.sources : []) {
            if (isObj(src) && src.type === 'file' && !isInsideFolder(src.path)) problems.push(`unsafe-path:${src.path}`);
        }
    }
    for (const entry of doc.sync) {
        if (!isObj(entry) || typeof entry.file !== 'string' || !isInsideFolder(entry.file) || !entry.file.startsWith('sync/')) problems.push(`sync-file-outside-sync-folder:${isObj(entry) ? entry.file : entry}`);
    }
    for (const rec of ['original', 'backing', 'solo']) {
        const id = doc.selected?.[rec];
        if (typeof id === 'string' && !ids.has(id)) problems.push(`selected-unknown-recording:${id}`);
    }
    return { doc, problems, readOnly: parsed.readOnly };
}

/** The text written to disk: two-space JSON, known fields first in a fixed order, the rest after, a closing newline. */
export function serializeFormatFile(doc, order, indent = 2) {
    const out = {};
    for (const key of order) if (doc[key] !== undefined) out[key] = doc[key];
    for (const key of Object.keys(doc)) if (!(key in out)) out[key] = doc[key];
    return `${JSON.stringify(out, null, indent)}\n`;
}
const SONG_ORDER = ['format', 'version', 'song', 'pinned', 'tabs', 'defaultTab', 'recordings', 'selected', 'sync', 'removed', 'ignored', 'index'];
export const serializeSongJson = (doc) => serializeFormatFile(doc, SONG_ORDER, 0);   // no indentation: every device syncs these

/**
 * Records portable file index entries ({ size, sha256 } for loose scores, { size, summary } for .mpak) on a song.json draft.
 * Pack summaries go in `index.packSummaries`, without sync points (the caller passes them through packSyncs.js slimSummary).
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

// ---- the merge -------------------------------------------------------------------------------------------------------------

/** Single value: ours where we changed it from base, else theirs. */
const pick = (base, ours, theirs) => (same(ours, base) ? theirs : ours);

/** Set of strings (removed, ignored): theirs plus what we added, minus what we removed. */
export function mergeStringSets(base = [], ours = [], theirs = []) {
    const b = new Set(base), o = new Set(ours), t = new Set(theirs);
    const out = theirs.filter((x) => !(b.has(x) && !o.has(x)));
    for (const x of ours) if (!b.has(x) && !t.has(x)) out.push(x);
    return [...new Set(out)];
}

/** Keyed list or map entries. `key` maps an entry to its identity; `entry` merges one entry present on both sides. */
function mergeKeyed(baseList, oursList, theirsList, key, mergeEntry) {
    const b = new Map(baseList.map((e) => [key(e), e])), o = new Map(oursList.map((e) => [key(e), e])), t = new Map(theirsList.map((e) => [key(e), e]));
    const out = [];
    for (const [k, theirEntry] of t) {
        if (b.has(k) && !o.has(k)) continue;           // we deleted it from our copy
        if (!o.has(k)) { out.push(theirEntry); continue; }
        out.push(same(o.get(k), b.get(k)) ? theirEntry : mergeEntry(b.get(k), o.get(k), theirEntry));
    }
    for (const [k, ourEntry] of o) if (!t.has(k) && !b.has(k)) out.push(ourEntry);   // we added it; if it was removed meanwhile by them, our edit wins
    for (const [k, ourEntry] of o) if (!t.has(k) && b.has(k) && !same(ourEntry, b.get(k))) out.push(ourEntry); // they deleted it but we edited it: keep our edit
    return out;
}

/** Field by field: our value where we changed it, else theirs; a field only they have is kept. */
function mergeFields(base = {}, ours = {}, theirs = {}) {
    const out = { ...theirs };
    for (const k of new Set([...Object.keys(base), ...Object.keys(ours)])) {
        const v = pick(base[k], ours[k], theirs[k]);
        if (v === undefined) delete out[k]; else out[k] = v;
    }
    return out;
}

const sourceKey = (s) => (isObj(s) ? `${s.type}|${s.path ?? s.videoId ?? s.url ?? s.sha256 ?? ''}` : stableStringify(s));
function mergeRecording(base, ours, theirs) {
    base = base || {};   // a merge with no known base (two copies met for the first time) has no entry to start from
    const merged = mergeFields(base, ours, theirs);
    if (Array.isArray(ours.sources) || Array.isArray(theirs.sources)) {
        const lists = [base.sources || [], ours.sources || [], theirs.sources || []];
        merged.sources = mergeKeyed(lists[0], lists[1], lists[2], sourceKey, (b, o, t) => mergeFields(b, o, t));
    }
    return merged;
}

/**
 * Merges our intended document onto the one now stored. `base` is the document `ours` was made from (null when we meant to create
 * the file). Pure; none of the three is changed.
 */
export function mergeSongJson(base, ours, theirs) {
    const b = base || newSongJson();
    const out = { ...clone(theirs) };
    for (const key of ['song', 'pinned', 'defaultTab']) {
        const v = pick(b[key], ours[key], theirs[key]);
        if (v === undefined) delete out[key]; else out[key] = clone(v);
    }
    if (isObj(ours.song) || isObj(theirs.song) || isObj(b.song)) {
        const song = mergeFields(b.song, ours.song, theirs.song);
        if (Object.keys(song).length) out.song = clone(song); else delete out.song;
    }
    const selected = mergeFields(b.selected, ours.selected, theirs.selected);
    if (Object.keys(selected).length) out.selected = clone(selected); else delete out.selected;
    const tabs = mergeKeyed(
        Object.entries(b.tabs || {}), Object.entries(ours.tabs || {}), Object.entries(theirs.tabs || {}), ([k]) => k,
        (be, [k, ot], [, tt]) => [k, mergeFields(be?.[1], ot, tt)],
    );
    out.tabs = clone(Object.fromEntries(tabs));
    out.recordings = clone(mergeKeyed(b.recordings || [], ours.recordings || [], theirs.recordings || [], (r) => r?.id, mergeRecording));
    out.sync = clone(mergeKeyed(b.sync || [], ours.sync || [], theirs.sync || [], (e) => e?.file, (_b, o) => o));
    out.removed = mergeStringSets(b.removed, ours.removed, theirs.removed);
    out.ignored = mergeStringSets(b.ignored, ours.ignored, theirs.ignored);
    if (isObj(b.index) || isObj(ours.index) || isObj(theirs.index)) {
        const idx = {};
        for (const sub of ['scores', 'packSummaries']) {   // the earlier `packs` is not carried over
            const m = mergeFields(isObj(b.index?.[sub]) ? b.index[sub] : {}, isObj(ours.index?.[sub]) ? ours.index[sub] : {}, isObj(theirs.index?.[sub]) ? theirs.index[sub] : {});
            if (Object.keys(m).length) idx[sub] = clone(m);
        }
        if (Object.keys(idx).length) out.index = idx; else delete out.index;
    }
    // Any other top-level field: ours where we changed it
    for (const key of new Set([...Object.keys(b), ...Object.keys(ours)])) {
        if (['format', 'version', 'song', 'pinned', 'defaultTab', 'selected', 'tabs', 'recordings', 'sync', 'removed', 'ignored', 'index'].includes(key)) continue;
        const v = pick(b[key], ours[key], theirs[key]);
        if (v === undefined) delete out[key]; else out[key] = clone(v);
    }
    return out;
}

// ---- reading and writing on a store ---------------------------------------------------------------------------------------

/** What `readFormatFile` gives: { doc, problems, readOnly, version } or null when the file is absent. */
export async function readFormatFile(store, path, parse) {
    const entry = await store.stat(path);
    if (!entry) return null;
    // The version is taken BEFORE the bytes are read: a write landing between the stat and the read leaves old bytes with an old version,
    // so a save based on them conflicts and merges. A stat after the read would pair old bytes with the newer version and overwrite silently.
    const text = await readText(store, path);
    return { ...parse(text), version: entry.version };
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
            const { version } = await writeText(store, path, serialize(doc), ifVersion === undefined ? {} : { ifVersion });
            return { doc, version, merged };
        } catch (err) {
            if (!(err instanceof ConflictError) || attempt >= attempts - 1) throw err;
            const stored = await readFormatFile(store, path, parse);
            if (stored && (!stored.doc || stored.readOnly)) throw new JsonDocError(`${path} cannot be read by this version of the app, so it was not replaced`);
            if (!stored) { doc = next; ifVersion = null; continue; }
            doc = merge(currentBase, doc, stored.doc);
            currentBase = stored.doc;
            ifVersion = stored.version;
            merged = true;
        }
    }
}

const SONG_OPS = { parse: parseSongJson, merge: mergeSongJson, serialize: serializeSongJson };

/** song.json of a folder: { doc, problems, readOnly, version } or null when there is none. */
export const readSongJson = (store, folder) => readFormatFile(store, `${folder}/song.json`, parseSongJson);

/** Saves a song.json edit; see saveFormatFile. `base` null with `baseVersion` undefined means "create it, only if it does not exist". */
export function saveSongJson(store, folder, args) {
    if (args.next?.version > SONG_VERSION) throw new JsonDocError('Refusing to write a newer song.json version');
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
