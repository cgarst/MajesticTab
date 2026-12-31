// storage/packSyncs.js
// A pack's sync points live in the pack. song.json's `index.packSummaries` lets a device list a song without opening its
// packs, so it holds only a stub of each sync map: { stub: 1, anchorType, count, hash }. The points are read back from the
// pack when the song is opened; an export reads them itself (library-read). `hash` is of the map's content, so the merge still tells two maps apart.
// The stubs and hashes are made in Rust (libraryRules.js: `slimSummary`, `syncKeys`).
import { bytesSource, openMpak } from '../mpak/core/index.js';
import { libraryRule } from './libraryRules.js';
import { storeSource } from './packStore.js';

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const pickObj = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));

export const isSyncStub = (data) => isObj(data) && data.stub === 1;

/** The summary of an open-able pack as the merge reads it (library-read's `read_pack_summary`), or null. */
export async function readPackSummary(source) {
    try {
        const opened = await openMpak(source);
        const m = opened.manifest;
        if (!m || typeof m !== 'object') return null;
        const warnings = [...(opened.warnings || [])];
        const scores = (Array.isArray(m.scores) ? m.scores : []).filter((t) => t && typeof t === 'object').map((t) => ({
            ...pickObj(t, ['id', 'sha256', 'format', 'path', 'externalPath', 'size', 'label', 'startPage', 'endPage']),
            alternates: (Array.isArray(t.alternates) ? t.alternates : []).filter((a) => a && typeof a === 'object').map((a) => pickObj(a, ['id', 'sha256', 'format'])),
        }));
        const flat = [];
        for (const r of Array.isArray(m.recordings) ? m.recordings : []) {
            if (!r || typeof r !== 'object') continue;
            if (Array.isArray(r.stems) && r.stems.length) {
                const { stems, ...parent } = r;
                flat.push(parent, ...stems.map((s) => (s && typeof s === 'object' ? { ...s, role: 'stem', stemOf: r.id } : s)));
            } else flat.push(r);
        }
        const recordings = [];
        for (const r of flat) {
            if (!r || typeof r !== 'object') continue;
            const sync = {};
            if (r.sync && typeof r.sync === 'object') {
                for (const [scoreId, syncPath] of Object.entries(r.sync)) {
                    try {
                        const doc = JSON.parse(new TextDecoder().decode(await opened.file(syncPath)));
                        if (doc && typeof doc === 'object') sync[scoreId] = doc;
                    } catch (err) { warnings.push(`${syncPath}: ${err?.message || err}`); }
                }
            }
            recordings.push({ ...pickObj(r, ['id', 'role', 'label', 'stems', 'stem', 'stemOf', 'stemsComplete', 'syncFrom', 'syncOffsetMs']), sources: Array.isArray(r.sources) ? r.sources : [], sync });
        }
        const summary = { id: m.id ?? null };
        for (const k of ['title', 'artist']) if (m.song?.[k] !== undefined) summary[k] = m.song[k];
        return { ...summary, scores, recordings, warnings };
    } catch { return null; }
}

export const packSummaryOfBytes = (bytes) => readPackSummary(bytesSource(bytes));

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
            const summary = await readPackSummary(storeSource(store, path, entry.size, entry.version));
            const maps = (summary?.recordings || []).flatMap((rec) => Object.values(rec.sync || {})).filter((data) => Array.isArray(data?.points));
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
