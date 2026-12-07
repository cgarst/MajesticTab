// storage/libraryDocs.js
// The documents in a backup's header (storage/mtbackup.js): profile.json, with the settings and the SoundFont list, and an
// empty library.json, which v1.2.11 and v1.2.12 require. Nothing here touches IndexedDB or a store.
//
// Both have a `format` and a `version`. A reader refuses a newer version and keeps fields it does not know.

export const LIBRARY_FORMAT = 'majestictab_library';
export const PROFILE_FORMAT = 'majestictab_profile';
export const DOC_VERSION = 1;

const SETTING_KEYS_IN_PACKS = ['ytCache', 'audioSync'];

export class DocError extends Error {}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkEnvelope(doc, format) {
    if (!isObject(doc) || doc.format !== format) throw new DocError(`Not a ${format} document`);
    if (typeof doc.version !== 'number' || doc.version < 1) throw new DocError('Missing version');
    if (doc.version > DOC_VERSION) throw new DocError(`This ${format} document is from a newer version of MajesticTab (v${doc.version})`);
}

export const emptyLibraryDoc = ({ now = Date.now() } = {}) => ({ format: LIBRARY_FORMAT, version: DOC_VERSION, updatedAt: now, songs: [], recents: [], setlists: [] });

/**
 * @param settings   what collectAllSettings returns. Per-song data that the song folders carry (recordings, sync points) is left out.
 * @param soundFonts [{ id, name, size, addedAt, sha256? }]  the list, never the bytes
 */
export function toProfileDoc({ settings = {}, soundFonts = [] } = {}, { now = Date.now() } = {}) {
    const kept = Object.fromEntries(Object.entries(settings).filter(([k]) => !SETTING_KEYS_IN_PACKS.includes(k)));
    return {
        format: PROFILE_FORMAT, version: DOC_VERSION, updatedAt: now, settings: kept,
        soundFonts: soundFonts.map(({ id, name, size, addedAt, sha256 }) => ({ id, name, size, addedAt, ...(sha256 ? { sha256 } : {}) })),
    };
}

export function fromProfileDoc(doc) {
    checkEnvelope(doc, PROFILE_FORMAT);
    if (doc.settings !== undefined && !isObject(doc.settings)) throw new DocError('settings must be an object');
    return { settings: doc.settings || {}, soundFonts: Array.isArray(doc.soundFonts) ? doc.soundFonts : [] };
}
