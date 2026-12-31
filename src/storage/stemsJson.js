// storage/stemsJson.js
// stems.json of a stem group folder (decided 2026-11-24, wiring step 3b): a folder inside a song folder that holds the stem audio files of one
// split and this file. { format: "majestictab_stems", version: 1, mix: <recording id or absent>, stems: [{ file, name, instrument, sha256, size, provenance? }] }.
// `provenance` is how the stem came to be (src/provenance.js, MusicPackSpec 6.5): `{ method: 'generated', tool }` for a split made by the app, `{ method: 'supplied' }` for files the person gave.
// `file` is the audio file's name inside the group folder; `mix` optionally links the group to the song's mix recording (a recording id of song.json).
// It is an app-side file: NOT part of the mpak spec, never written into an exported pack. Levels and mutes are not in it (device-local, settings
// never sync). Same reading and writing rules as song.json and book.json (songJson.js): a file the app cannot read is never replaced, unknown fields
// are kept, entries that fail a check are reported in `problems` and kept, writes use ifVersion and merge entry by entry on a conflict (stems are matched by
// file; `mix` takes the writer's value where it changed it), and a newer version is read as far as it is understood and never written.
import { formatOps, readFormatFile, saveFormatFile, same, JsonDocError } from './songJson.js';

export const STEMS_FORMAT = 'majestictab_stems';
export const STEMS_VERSION = 1;
export const STEMS_FILE = 'stems.json';
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export const newStemsJson = () => ({ format: STEMS_FORMAT, version: STEMS_VERSION, stems: [] });

const OPS = formatOps('stems');

/** stems.json of a group folder: { doc, problems, readOnly, version } or null when there is none. */
export const readStemsJson = (store, folder) => readFormatFile(store, `${folder}/${STEMS_FILE}`, OPS.parse);

/** Saves a stems.json edit with ifVersion; see saveFormatFile. `base` null with `baseVersion` null means "create it, only if it does not exist". */
export function saveStemsJson(store, folder, args) {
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
