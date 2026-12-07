// storage/conversionRecord.js
// The record that a device converted (or downloaded) the earlier library, written by v1.2.11 and v1.2.12 into the device-local cache database.
// The app no longer converts. It only reads the record, for the two "Remove the old library" tasks and the cloud's marker (conversionMarker.js).
// Pure: `kv` is { get, put }.
export const MANIFEST_KEY = 'conversion:manifest';

/** The record, or null on a device that never converted. */
export const conversionStatus = async (kv) => (await kv.get(MANIFEST_KEY)) || null;

/** Notes that the old library is being removed from this device (a removal that stops part way is offered again). */
export async function markOldLibraryRemoved(kv, now = Date.now()) {
    const m = await conversionStatus(kv);
    if (!m || m.state !== 'done') return false;
    await kv.put(MANIFEST_KEY, { ...m, oldRemovedAt: now });
    return true;
}
