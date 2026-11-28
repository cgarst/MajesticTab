// storage/conversionMarker.js
// The cloud hand-over, step 1 (cloud-handover-design.md, decided 2026-11-28): one device converts, the others download.
// The device that converted writes `_library/conversion.json` to its sync location after its first complete tree sync there: when, which device,
// how many songs. It is library app data in the cloud tree, not part of any pack. It is written once and create-only, never replaced. Tree sync
// skips it (treeSync.js syncSkipReason): it lives on the cloud side only, so a device never re-sends its own copy or keeps two.
// Another device that finds it at its startup prompt downloads the converted library in place of converting its own (conversionPrompt.js).
// Pure with respect to the app: the stores follow contract.js, the manifest table is { get, put }.
import { ConflictError, NotFoundError } from './contract.js';

export const CONVERSION_MARKER_PATH = '_library/conversion.json';
const FORMAT = 'majestictab_conversion';

/** The marker in `remote`, or null when there is none or it cannot be read as one. */
export async function readConversionMarker(remote) {
    let bytes;
    try { bytes = await remote.read(CONVERSION_MARKER_PATH); } catch (err) { if (err instanceof NotFoundError || err?.name === 'NotFoundError') return null; throw err; }
    try {
        const m = JSON.parse(new TextDecoder().decode(bytes));
        if (m?.format !== FORMAT || !m.at) return null;
        return { at: m.at, device: String(m.device || ''), songs: Number.isFinite(m.songs) ? m.songs : null,
            // step 2: when the converting device read its old library (late edits on other devices are measured from it) and how it stored songs;
            // a marker written before step 2 has neither, and then nothing is carried over
            sourceAt: Number.isFinite(m.sourceAt) ? m.sourceAt : null, rule: m.rule && typeof m.rule === 'object' ? m.rule : null,
            // the old cloud layout as the converting device converted it (lateEdits.js pinOldCloud); null in a marker written before it
            oldCloud: m.oldCloud && typeof m.oldCloud === 'object' && m.oldCloud.packs && typeof m.oldCloud.packs === 'object' ? { packs: m.oldCloud.packs, setlists: m.oldCloud.setlists || {} } : null };
    } catch { return null; }
}

/** Writes the marker, create-only. 'written', or 'exists' when one is there already (it is never replaced). */
export async function writeConversionMarker(remote, { at, device, songs, sourceAt = null, rule = null, oldCloud = null }) {
    const text = JSON.stringify({ format: FORMAT, version: 1, at, device: device || '', songs: songs ?? null, ...(Number.isFinite(sourceAt) ? { sourceAt } : {}), ...(rule ? { rule } : {}), ...(oldCloud ? { oldCloud } : {}) }, null, 2);
    try { await remote.write(CONVERSION_MARKER_PATH, new TextEncoder().encode(text), { ifVersion: null }); return 'written'; } catch (err) {
        if (err instanceof ConflictError || err?.name === 'ConflictError') return 'exists';
        throw err;
    }
}

/**
 * After a tree sync with `remote` at `location`: on a device that converted its own library (not one that downloaded it), the first complete sync
 * to a location writes the marker there. A sync with failures waits for the next one. The manifest remembers each location it was done for.
 * @returns 'written' | 'exists' | null (nothing to do)
 */
export async function markAfterTreeSync({ kv, remote, location, report, songs, device, pinOldCloud = null, now = Date.now() }) {
    const { MANIFEST_KEY, conversionStatus } = await import('./libraryConversion.js');   // lazily: tree sync imports this module for the path only
    const m = await conversionStatus(kv);
    if (!m || m.state !== 'done' || m.source === 'download' || !location) return null;
    if (m.markers?.[location]) return null;
    if (report?.counts?.failed) return null;
    // the source time: when this device read its old library for the conversion (the live read's record time), else when the conversion started
    const read = Date.parse(m.recordTime);
    const sourceAt = Number.isFinite(read) ? read : (Number.isFinite(m.startedAt) ? m.startedAt : null);
    // the old cloud layout as converted (`pinOldCloud(location)`, app side): a device without it, or a failure, leaves the time cutoff to other devices
    let oldCloud = null;
    if (pinOldCloud) { try { oldCloud = await pinOldCloud(location); } catch { oldCloud = null; } }
    const out = await writeConversionMarker(remote, { at: m.finishedAt || now, device, songs, sourceAt, rule: m.rule || null, oldCloud });
    await kv.put(MANIFEST_KEY, { ...m, markers: { ...(m.markers || {}), [location]: now } });
    return out;
}
