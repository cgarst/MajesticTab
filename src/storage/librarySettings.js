// storage/librarySettings.js
// The folder library's own place for what syncs besides songs (decided 2026-11-28), under `_library/`. Never the old layout's profile.json,
// which older versions of the app read and which tree sync leaves alone.
//   _library/settings/search-providers.json   the search providers and their deleted markers: the only setting that syncs (AGENTS.md). Merged
//                                             with the same rule as before (recordSync.mergeSourceLists: newer edit wins, a deletion marker beats
//                                             older edits) with each device's own list when the library is read and when the list is edited
//                                             (folderLibraryProviders.js). The folder itself is carried between devices by whatever syncs it.
//   _library/soundfonts/<id>.<ext>            a SoundFont's bytes, named by its id (the same ids as the device's SoundFont store and the old layout)
//   _library/soundfonts/<id>.json             what the SoundFont list shows: { id, name, size, addedAt, file }
// Pure: no store or browser access here.
import { mergeSourceLists, readSourceList, readTombstones } from '../recordSync.js';

export const PROVIDERS_PATH = '_library/settings/search-providers.json';
export const SOUNDFONT_DIR = '_library/soundfonts/';
const PROVIDERS_FORMAT = 'majestictab_search_providers';
const FONT_FORMAT = 'majestictab_soundfont';

// ---- search providers ----
// The built-ins come from the app, so the file lists only custom providers. A built-in picked as the default is named in `defaults`
// ({ tab, audio }: { id, at }). In memory it is an entry with no address; the device's own entry fills the rest.
const PICKS = [['tab', 'defaultAt'], ['audio', 'audioDefaultAt']];
const pickOnly = (s) => (s.isSeed ? { id: s.id, isSeed: true, ...(s.defaultAt && { defaultAt: s.defaultAt }), ...(s.audioDefaultAt && { audioDefaultAt: s.audioDefaultAt }) } : s);
function withDefaults(sources, defaults) {
    const out = sources.map((s) => ({ ...s }));
    for (const [kind, key] of PICKS) {
        const { id, at } = defaults?.[kind] || {};
        if (!id || !(Number(at) > 0)) continue;
        let entry = out.find((s) => s.id === id);
        if (!entry) out.push(entry = { id, isSeed: true });
        entry[key] = Math.max(Number(entry[key]) || 0, Number(at));
    }
    return out;
}
/** { doc: { sources, deleted } } from the file's text; an unreadable or foreign file, or a newer version, gives { readOnly: true } and is never written. */
export function parseProviders(text) {
    let doc;
    try { doc = JSON.parse(text); } catch { return { doc: null, readOnly: true, problems: ['unreadable'] }; }
    if (doc?.format !== PROVIDERS_FORMAT) return { doc: null, readOnly: true, problems: ['not a search provider list'] };
    if (Number(doc.version) > 1) return { doc, readOnly: true, problems: ['newer-version'] };
    // A built-in written out in full (by an earlier version) counts only for its pick.
    return { doc: newProviders(readSourceList(doc.sources).map(pickOnly), doc.deleted, doc.defaults), readOnly: false, problems: [] };
}
export const newProviders = (sources = [], deleted = {}, defaults = null) => ({ format: PROVIDERS_FORMAT, version: 1, sources: withDefaults(readSourceList(sources), defaults), deleted: readTombstones(deleted) });
/** Stable text: the same list gives the same bytes on every device. */
export function serializeProviders(doc) {
    const all = readSourceList(doc.sources);
    const sources = all.filter((s) => !s.isSeed).sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
    const defaults = {};
    for (const [kind, key] of PICKS) {
        const [top] = all.filter((s) => Number(s[key]) > 0).sort((a, b) => b[key] - a[key]);
        if (top?.isSeed) defaults[kind] = { id: top.id, at: Number(top[key]) };
    }
    const deleted = Object.fromEntries(Object.entries(readTombstones(doc.deleted)).sort(([a], [b]) => (a < b ? -1 : 1)));
    return `${JSON.stringify({ format: PROVIDERS_FORMAT, version: 1, sources, ...(Object.keys(defaults).length ? { defaults } : {}), deleted }, null, 2)}\n`;
}
/** Two lists combined: every entry carries its own time, and deletions their markers. */
export function mergeProviders(a, b) {
    const { sources, tombs } = mergeSourceLists(readSourceList(a?.sources), readSourceList(b?.sources), readTombstones(a?.deleted), readTombstones(b?.deleted));
    return newProviders(sources, tombs);
}

// ---- SoundFonts ----
const extOf = (name) => (/\.sf3$/i.test(String(name || '')) ? '.sf3' : '.sf2');
export const fontFilePath = (id, name) => `${SOUNDFONT_DIR}${id}${extOf(name)}`;
export const fontMetaPath = (id) => `${SOUNDFONT_DIR}${id}.json`;
export const fontIdOfPath = (path) => { const m = /^_library\/soundfonts\/([^/]+)\.(?:sf2|sf3|json)$/i.exec(path); return m ? m[1] : null; };
export function fontMeta({ id, name, size, addedAt }) {
    return { format: FONT_FORMAT, version: 1, id: String(id), name: String(name || id), size: Number(size) || 0, addedAt: Number(addedAt) || 0, file: fontFilePath(id, name).slice(SOUNDFONT_DIR.length) };
}
export const serializeFontMeta = (meta) => `${JSON.stringify(fontMeta(meta), null, 2)}\n`;
export function parseFontMeta(text) {
    try { const m = JSON.parse(text); return m?.format === FONT_FORMAT && m.id ? fontMeta(m) : null; } catch { return null; }
}
