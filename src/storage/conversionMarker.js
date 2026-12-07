// storage/conversionMarker.js
// `_library/conversion.json` in a sync location says a device converted the earlier library there. v1.2.11 and v1.2.12 read it to offer a
// download instead of converting again, and "Remove the old library" in the sync location requires it (oldLayoutRemoval.js). The device
// that converted writes it after its first complete tree sync: when, which device, how many songs. Create-only, never replaced. Tree sync
// skips it (treeSync.js syncSkipReason): it lives on the cloud side only.
// Pure with respect to the app: the stores follow contract.js, the record table is { get, put }.
import { ConflictError, NotFoundError } from './contract.js';
import { MANIFEST_KEY, conversionStatus } from './conversionRecord.js';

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
            sourceAt: Number.isFinite(m.sourceAt) ? m.sourceAt : null, rule: m.rule && typeof m.rule === 'object' ? m.rule : null };
    } catch { return null; }
}

/** Writes the marker, create-only. 'written', or 'exists' when one is there already (it is never replaced). */
export async function writeConversionMarker(remote, { at, device, songs, sourceAt = null, rule = null }) {
    const text = JSON.stringify({ format: FORMAT, version: 1, at, device: device || '', songs: songs ?? null, ...(Number.isFinite(sourceAt) ? { sourceAt } : {}), ...(rule ? { rule } : {}) }, null, 2);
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
export async function markAfterTreeSync({ kv, remote, location, report, songs, device, now = Date.now() }) {
    const m = await conversionStatus(kv);
    if (!m || m.state !== 'done' || m.source === 'download' || !location) return null;
    if (m.markers?.[location]) return null;
    if (report?.counts?.failed) return null;
    // the source time: when this device read its old library for the conversion (the live read's record time), else when the conversion started
    const read = Date.parse(m.recordTime);
    const sourceAt = Number.isFinite(read) ? read : (Number.isFinite(m.startedAt) ? m.startedAt : null);
    const out = await writeConversionMarker(remote, { at: m.finishedAt || now, device, songs, sourceAt, rule: m.rule || null });
    await kv.put(MANIFEST_KEY, { ...m, markers: { ...(m.markers || {}), [location]: now } });
    return out;
}
