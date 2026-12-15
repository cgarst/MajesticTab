// storage/songFolderReplace.js
// Replaces one score file or pack of a song with a newer version of it: the same file is written over (ifVersion), and what song.json
// keeps by the old sha256 (the tab's details, the default tab, sync entries) moves to the new one.
// Pure with respect to the app: works on any store of contract.js.
import { ConflictError } from './contract.js';
import { readSongJson, updateSongJson } from './songJson.js';
import { sha256 } from '../mpak/core/index.js';

const toBytes = (d) => (d instanceof Uint8Array ? d : new Uint8Array(d));

/**
 * @param req { rel (the file's path inside the song folder), data, tuning?, stringCount?, hasEmbeddedAudio? (true or false, from the new file; left out when not known), moved? }
 *   `moved` is for a pack, [[old score sha256, new score sha256]]: the old pack is not read (it may be in the cloud only)
 * @returns { ok: true, changed, sha256, version } | { ok: false, reason }
 */
export async function replaceScoreFile(store, songPath, { rel, data, tuning = null, stringCount = null, hasEmbeddedAudio = null, moved = null }) {
    const full = `${songPath}/${rel}`;
    const bytes = toBytes(data);
    if (!bytes.byteLength) return { ok: false, reason: 'empty-file' };
    try {
        const entry = await store.stat(full);
        if (!entry) return { ok: false, reason: 'missing' };
        const before = moved ? null : await sha256(toBytes(await store.read(full)));
        const after = await sha256(bytes);
        if (before === after) return { ok: true, changed: false, sha256: after, version: entry.version };
        const pairs = new Map(moved || [[before, after]]);
        const { version } = await store.write(full, bytes, { ifVersion: entry.version });
        if (await readSongJson(store, songPath)) {
            await updateSongJson(store, songPath, (doc) => {
                // a loose text tab is keyed by its name, so its entry stays where it is
                for (const [from, to] of pairs) {
                    if (!doc.tabs[from]) continue;
                    const details = { ...doc.tabs[from] };
                    if (tuning) details.tuning = tuning;
                    if (stringCount) details.stringCount = stringCount;
                    // the audio of the old file is not the new one's: it is set from the new file, or dropped to be read again
                    if (hasEmbeddedAudio === true) details.hasEmbeddedAudio = true; else delete details.hasEmbeddedAudio;
                    doc.tabs[to] = details;
                    delete doc.tabs[from];
                }
                if (pairs.has(doc.defaultTab)) doc.defaultTab = pairs.get(doc.defaultTab);
                doc.sync = doc.sync.map((e) => (pairs.has(e?.score) ? { ...e, score: pairs.get(e.score) } : e));
            });
        }
        return { ok: true, changed: true, sha256: after, version };
    } catch (err) { return { ok: false, reason: err instanceof ConflictError ? 'conflict' : (err?.message || 'error') }; }
}
