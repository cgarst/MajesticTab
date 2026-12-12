// storage/stemsJson.js
// stems.json of a stem group folder (decided 2026-11-24, wiring step 3b): a folder inside a song folder that holds the stem audio files of one
// split and this file. { format: "majestictab_stems", version: 1, mix: <recording id or absent>, stems: [{ file, name, instrument, sha256, size, provenance? }] }.
// `provenance` is how the stem came to be (src/provenance.js, MusicPackSpec 6.5): `{ method: 'generated', tool }` for a split made by the app, `{ method: 'supplied' }` for files the person gave.
// `file` is the audio file's name inside the group folder; `mix` optionally links the group to the song's mix recording (a recording id of song.json).
// It is an app-side file: NOT part of the mpak spec, never written into an exported pack. Levels and mutes are not in it (device-local, settings
// never sync). Same reading and writing rules as song.json and book.json (songJson.js): a file the app cannot read is never replaced, unknown fields
// are kept, entries that fail a check are reported in `problems` and kept, writes use ifVersion and merge entry by entry on a conflict, and a newer
// version is read as far as it is understood and never written.
import {
    parseFormatFile, serializeFormatFile, readFormatFile, saveFormatFile, same, stableStringify, isInsideFolder, JsonDocError,
} from './songJson.js';

export const STEMS_FORMAT = 'majestictab_stems';
export const STEMS_VERSION = 1;
export const STEMS_FILE = 'stems.json';
const SHA256 = /^[0-9a-f]{64}$/;
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export const newStemsJson = () => ({ format: STEMS_FORMAT, version: STEMS_VERSION, stems: [] });

/** Problems of one stem entry (shape only). An empty array means the entry is fine. */
export function checkStemEntry(e) {
    if (!isObj(e)) return ['stem-not-an-object'];
    const out = [];
    if (typeof e.file !== 'string' || !e.file) out.push('stem-without-file');
    else if (e.file.includes('/') || !isInsideFolder(e.file)) out.push(`stem-file-not-in-folder:${e.file}`);
    if (e.sha256 !== undefined && !(typeof e.sha256 === 'string' && SHA256.test(e.sha256))) out.push(`stem-sha256-bad:${e.file}`);
    if (e.size !== undefined && !(Number.isInteger(e.size) && e.size >= 0)) out.push(`stem-size-bad:${e.file}`);
    for (const k of ['name', 'instrument']) if (e[k] !== undefined && typeof e[k] !== 'string') out.push(`stem-${k}-bad:${e.file}`);
    if (e.provenance !== undefined && !isObj(e.provenance)) out.push(`stem-provenance-bad:${e.file}`);
    return out;
}

/** Checks a document: the problems parseStemsJson would report for it. */
export function validateStemsJson(doc) {
    if (!isObj(doc)) return ['not-an-object'];
    const problems = [];
    if (doc.format !== STEMS_FORMAT) problems.push('wrong-format');
    if (!Array.isArray(doc.stems)) problems.push('stems-not-an-array');
    if (doc.mix !== undefined && (typeof doc.mix !== 'string' || !doc.mix)) problems.push('mix-not-a-recording-id');
    const seen = new Set();
    for (const e of Array.isArray(doc.stems) ? doc.stems : []) {
        problems.push(...checkStemEntry(e));
        if (isObj(e) && typeof e.file === 'string') { if (seen.has(e.file)) problems.push(`duplicate-stem-file:${e.file}`); seen.add(e.file); }
    }
    return problems;
}

/** Parses stems.json text. Returns { doc, problems, readOnly }; `doc` is null when the file cannot be used. Unknown fields stay. */
export function parseStemsJson(text) {
    const parsed = parseFormatFile(text, STEMS_FORMAT, STEMS_VERSION);
    if (!parsed.doc) return parsed;
    const { doc, problems } = parsed;
    if (!Array.isArray(doc.stems)) { if (doc.stems !== undefined) problems.push('stems-not-an-array'); doc.stems = []; }
    if (doc.mix !== undefined && (typeof doc.mix !== 'string' || !doc.mix)) { problems.push('mix-not-a-recording-id'); delete doc.mix; }
    const seen = new Set();
    for (const e of doc.stems) {
        problems.push(...checkStemEntry(e));
        if (isObj(e) && typeof e.file === 'string') { if (seen.has(e.file)) problems.push(`duplicate-stem-file:${e.file}`); seen.add(e.file); }
    }
    return parsed;
}

export const serializeStemsJson = (doc) => serializeFormatFile(doc, ['format', 'version', 'mix', 'stems']);

const entryKey = (e) => (isObj(e) && typeof e.file === 'string' ? e.file : stableStringify(e));
function mergeFields(base = {}, ours = {}, theirs = {}) {
    const out = { ...theirs };
    for (const k of new Set([...Object.keys(base), ...Object.keys(ours)])) {
        const v = same(ours[k], base[k]) ? theirs[k] : ours[k];
        if (v === undefined) delete out[k]; else out[k] = v;
    }
    return out;
}

/** Three-way merge like mergeSongJson: stems are matched by file (one we removed stays removed, one we added is kept, a field we changed wins); `mix` takes our value where we changed it. */
export function mergeStemsJson(base, ours, theirs) {
    const b = base || newStemsJson();
    const out = clone(theirs);
    if (!same(ours.mix, b.mix)) { if (ours.mix === undefined) delete out.mix; else out.mix = ours.mix; }
    const bm = new Map(b.stems.map((e) => [entryKey(e), e])), om = new Map(ours.stems.map((e) => [entryKey(e), e])), tm = new Map(theirs.stems.map((e) => [entryKey(e), e]));
    const stems = [];
    for (const [k, t] of tm) {
        if (bm.has(k) && !om.has(k)) continue;
        if (!om.has(k)) { stems.push(t); continue; }
        stems.push(same(om.get(k), bm.get(k)) ? t : mergeFields(bm.get(k), om.get(k), t));
    }
    for (const [k, o] of om) if (!tm.has(k) && !bm.has(k)) stems.push(o);
    out.stems = clone(stems);
    // fields neither side knows about stay as theirs; ours where we changed them
    for (const k of new Set([...Object.keys(b), ...Object.keys(ours)])) {
        if (['format', 'version', 'mix', 'stems'].includes(k)) continue;
        if (!same(ours[k], b[k])) { if (ours[k] === undefined) delete out[k]; else out[k] = clone(ours[k]); }
    }
    return out;
}

const OPS = { parse: parseStemsJson, merge: mergeStemsJson, serialize: serializeStemsJson };

/** stems.json of a group folder: { doc, problems, readOnly, version } or null when there is none. */
export const readStemsJson = (store, folder) => readFormatFile(store, `${folder}/${STEMS_FILE}`, parseStemsJson);

/** Saves a stems.json edit with ifVersion; see saveFormatFile. `base` null with `baseVersion` null means "create it, only if it does not exist". */
export function saveStemsJson(store, folder, args) {
    if (args.next?.version > STEMS_VERSION) throw new JsonDocError('Refusing to write a newer stems.json version');
    return saveFormatFile(store, `${folder}/${STEMS_FILE}`, args, OPS);
}

/** Read, change, save. A file the app cannot read (or a newer version) is never replaced. */
export async function updateStemsJson(store, folder, change) {
    const stored = await readStemsJson(store, folder);
    if (stored && (!stored.doc || stored.readOnly)) throw new JsonDocError(`${folder}/${STEMS_FILE} cannot be read by this version of the app, so it was not changed`);
    const base = stored ? stored.doc : null;
    const draft = clone(base) || newStemsJson();
    const next = change(draft) || draft;
    if (same(next, base)) return { doc: base, version: stored?.version ?? null, merged: false, unchanged: true };
    return saveStemsJson(store, folder, { base, baseVersion: stored ? stored.version : null, next });
}
