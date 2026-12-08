// storage/songFolderReplace.js
// Replaces one score file of a song with a newer version of it: the same file is written over (ifVersion), and what song.json
// keeps by the old sha256 (the tab's details, the default tab, sync entries) moves to the new one.
// Pure with respect to the app: works on any store of contract.js.
import { ConflictError } from './contract.js';
import { readSongJson, updateSongJson } from './songJson.js';
import { sha256 } from '../mpak/core/index.js';

const toBytes = (d) => (d instanceof Uint8Array ? d : new Uint8Array(d));

/**
 * @param req { rel (the score's path inside the song folder), data, tuning?, stringCount? }
 * @returns { ok: true, changed, sha256, version } | { ok: false, reason }
 */
export async function replaceScoreFile(store, songPath, { rel, data, tuning = null, stringCount = null }) {
    const full = `${songPath}/${rel}`;
    const bytes = toBytes(data);
    if (!bytes.byteLength) return { ok: false, reason: 'empty-file' };
    try {
        const entry = await store.stat(full);
        if (!entry) return { ok: false, reason: 'missing' };
        const before = await sha256(toBytes(await store.read(full)));
        const after = await sha256(bytes);
        if (before === after) return { ok: true, changed: false, sha256: after, version: entry.version };
        const { version } = await store.write(full, bytes, { ifVersion: entry.version });
        if (await readSongJson(store, songPath)) {
            await updateSongJson(store, songPath, (doc) => {
                // a loose text tab is keyed by its name, so its entry stays where it is
                if (doc.tabs[before]) {
                    const details = { ...doc.tabs[before] };
                    if (tuning) details.tuning = tuning;
                    if (stringCount) details.stringCount = stringCount;
                    doc.tabs[after] = details;
                    delete doc.tabs[before];
                }
                if (doc.defaultTab === before) doc.defaultTab = after;
                doc.sync = doc.sync.map((e) => (e?.score === before ? { ...e, score: after } : e));
            });
        }
        return { ok: true, changed: true, sha256: after, version };
    } catch (err) { return { ok: false, reason: err instanceof ConflictError ? 'conflict' : (err?.message || 'error') }; }
}
