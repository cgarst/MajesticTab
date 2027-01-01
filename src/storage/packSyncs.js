// storage/packSyncs.js
// A pack's sync points live in the pack. song.json's `index.packSummaries` lets a device list a song without opening its
// packs, so it holds only a stub of each sync map: { stub: 1, anchorType, count, hash }. The points are read back from the
// pack when the song is opened; an export reads them itself (library-read). `hash` is of the map's content, so the merge still tells two maps apart.
// The stubs and hashes are made in Rust (libraryRules.js: `slimSummary`, `syncKeys`).
import { bytesSource, openPackIndex, packSummary } from '../mpak/pack.js';
import { flattenStemLayer } from '../mpak/stemLayer.js';
import { libraryRule } from './libraryRules.js';
import { storeSource } from './packStore.js';

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

export const isSyncStub = (data) => isObj(data) && data.stub === 1;

/** The summary of an open-able pack as the merge reads it (library-read's `read_pack_summary`), or null. */
export async function readPackSummary(source) {
    try {
        return await packSummary(source);
    } catch { return null; }
}

export const packSummaryOfBytes = (bytes) => readPackSummary(bytesSource(bytes));

/** The sync maps of a pack, without its scores. One that cannot be read is left out. */
async function readSyncMaps(source) {
    const pack = await openPackIndex(source);
    const paths = new Set(flattenStemLayer(pack.manifest.recordings || []).flatMap((rec) => Object.values(rec?.sync || {})));
    const maps = await Promise.all([...paths].map(async (path) => {
        try { return JSON.parse(new TextDecoder().decode(await pack.file(path))); } catch { return null; }
    }));
    return maps.filter((data) => Array.isArray(data?.points));
}

const stubsOf = (view) => (view?.recordings || []).flatMap((r) => (r.syncs || []).filter((s) => isSyncStub(s.data)));

/**
 * Reads the points behind the view's stubs from its packs into `known` (hash -> sync data).
 * A pack that cannot be read leaves its stubs, which the player treats as no map.
 */
export async function readViewSyncs(store, view, known) {
    const wanted = stubsOf(view).filter((s) => !known.has(s.data.hash));
    const packs = new Set(wanted.flatMap((s) => s.origins.filter((o) => o.kind === 'pack').map((o) => o.pack)));
    for (const rel of packs) {
        try {
            const path = `${view.path}/${rel}`;
            const entry = await store.stat(path);
            if (!entry) continue;
            const maps = await readSyncMaps(storeSource(store, path, entry.size, entry.version));
            const keys = maps.length ? await libraryRule('syncKeys', { data: maps }) : [];
            maps.forEach((data, i) => known.set(keys[i], data));
        } catch (err) { console.warn(`[library] the sync points of ${rel} could not be read`, err); }
    }
}

/** Fills the view's stubs, in place, with what `known` holds. */
export function applySyncs(view, known) {
    for (const s of stubsOf(view)) {
        const data = known.get(s.data.hash);
        if (data) s.data = data;
    }
    return view;
}
