// storage/packSyncs.js
// A pack's sync points live in the pack. song.json's `index.packSummaries` lets a device list a song without opening its
// packs, so it holds only a stub of each sync map: { stub: 1, anchorType, count, hash }. The points are read back from the
// pack when the song is opened or exported. `hash` is of the map's content, so the merge still tells two maps apart.
import { bytesSource, openMpak } from '../mpak/core/index.js';
import { stableStringify } from './songJson.js';
import { storeSource } from './packStore.js';

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const pickObj = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));

export const isSyncStub = (data) => isObj(data) && data.stub === 1;

// cyrb53: a quick synchronous string hash (the merge cannot wait for crypto.subtle)
function hashText(text) {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        a = Math.imul(a ^ c, 2654435761);
        b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** What makes two sync maps the same one, for full data and for a stub alike. */
export const syncKey = (data) => (isSyncStub(data) ? data.hash : hashText(stableStringify({ anchorType: data.anchorType, points: data.points })));

/** A summary with each usable sync map replaced by its stub. A map that fails its check is left as it is, to be reported. Pure. */
export function slimSummary(summary) {
    if (!isObj(summary) || !Array.isArray(summary.recordings)) return summary;
    const slim = (rec) => {
        if (!isObj(rec)) return rec;
        const out = { ...rec };
        if (Array.isArray(rec.stems)) out.stems = rec.stems.map(slim);
        if (isObj(rec.sync)) {
            out.sync = Object.fromEntries(Object.entries(rec.sync).map(([id, d]) =>
                [id, isObj(d) && d.version === 1 && Array.isArray(d.points) ? { stub: 1, anchorType: d.anchorType, count: d.points.length, hash: syncKey(d) } : d]));
        }
        return out;
    };
    return { ...summary, recordings: summary.recordings.map(slim) };
}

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
 * A pack that cannot be read leaves its stubs, which the player and the export treat as no map.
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
            for (const rec of summary?.recordings || []) for (const data of Object.values(rec.sync || {})) {
                if (Array.isArray(data?.points)) known.set(syncKey(data), data);
            }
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

/** A copy of the view with its points read, for an export: nothing is kept, so a whole library does not stay in memory. */
export async function viewWithSyncs(store, view) {
    if (!stubsOf(view).length) return view;
    const known = new Map();
    await readViewSyncs(store, view, known);
    return applySyncs({ ...view, recordings: view.recordings.map((r) => ({ ...r, syncs: (r.syncs || []).map((s) => ({ ...s })) })) }, known);
}
