// storage/librarySettings.js
// The folder library's own place for what syncs besides songs (decided 2026-11-28), under `_library/`. Never the old layout's profile.json,
// which older versions of the app read and which tree sync leaves alone.
//   _library/settings/search-providers.json   the search providers and their deleted markers: the only setting that syncs (AGENTS.md). Merged
//                                             with the same rule as before (recordSync.mergeSourceLists: newer edit wins, a deletion marker beats
//                                             older edits), by tree sync on both sides and with each device's own list (folderLibraryDeviceSync.js)
//   _library/soundfonts/<id>.<ext>            a SoundFont's bytes, named by its id (the same ids as the device's SoundFont store and the old layout)
//   _library/soundfonts/<id>.json             what the SoundFont list shows: { id, name, size, addedAt, file }
// Pure: no store or browser access here.

export const SOUNDFONT_DIR = '_library/soundfonts/';
const FONT_FORMAT = 'majestictab_soundfont';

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
