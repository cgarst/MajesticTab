// storage/libraryTombstones.js
// Stage 4b: tombstone growth and device-file upkeep for `_library/` (see libraryRecords.js for the files). Pure rules plus small helpers
// over a store. Nothing calls it yet. Tested on memoryStore only.
//
//   - Tombstones are pruned by age (default 90 days). Today's `tombstones.json` has no pruning.
//   - The old rule is kept, keyed by path: a tombstone newer than the item means "removed elsewhere".
//   - A device whose baseline is older than the oldest kept tombstone cannot trust the tombstones to be complete (older ones may have been
//     pruned), so it does a full reconcile instead (`needsFullReconcile`). The rule is applied as written in the plan, with one addition for
//     a store with no tombstone left: a baseline older than the prune horizon also forces a full reconcile.
//   - A recents file untouched for months is LISTED for upkeep (`findIdleDeviceFiles`); this module never removes one.
import { ConflictError } from './contract.js';
import { listRecords, readRecord, updateRecord, newTombstone, tombstoneFileStem } from './libraryRecords.js';

export const TOMBSTONE_MAX_AGE_DAYS = 90;
export const DEVICE_IDLE_DAYS = 120;
const DAY = 86400000;

const toMs = (t) => (typeof t === 'number' ? t : typeof t === 'string' && Number.isFinite(Date.parse(t)) ? Date.parse(t) : null);
const foldPath = (path) => String(path).normalize('NFC').toLowerCase();

/** Splits tombstone documents into those kept and those older than the limit. Pure. `horizon` is the oldest deletedAt that is kept. */
export function pruneTombstones(docs, { now = Date.now(), maxAgeDays = TOMBSTONE_MAX_AGE_DAYS } = {}) {
    const horizon = now - maxAgeDays * DAY;
    const kept = [], pruned = [];
    for (const d of docs) (d.deletedAt < horizon ? pruned : kept).push(d);
    return { kept, pruned, horizon };
}

export const oldestTombstoneAt = (docs) => (docs.length ? Math.min(...docs.map((d) => d.deletedAt)) : null);

/**
 * Whether a device must list everything and compare, instead of trusting the tombstones. `baselineAt` is when this device's baseline was
 * taken (null: it has none). `kept` is the tombstone documents that are still stored (after pruning).
 */
export function needsFullReconcile({ baselineAt, kept, now = Date.now(), maxAgeDays = TOMBSTONE_MAX_AGE_DAYS }) {
    if (baselineAt === null || baselineAt === undefined) return true;
    const oldest = oldestTombstoneAt(kept);
    if (oldest !== null) return baselineAt < oldest;
    return baselineAt < now - maxAgeDays * DAY;
}

/**
 * path (folded) -> latest deletedAt. A path that something was moved back to since (`restoredAt` in any of the documents, which may come from two stores)
 * is left out: a moved file keeps its old time, so the deletion would otherwise hide it from sync.
 */
export function tombstoneIndex(docs) {
    const index = new Map(), restored = new Map();
    const latest = (map, k, t) => { if (t > (map.get(k) || 0)) map.set(k, t); };
    for (const d of docs) {
        const k = foldPath(d.path);
        latest(index, k, d.deletedAt);
        latest(restored, k, d.restoredAt || 0);
    }
    for (const [k, t] of restored) if (t >= index.get(k)) index.delete(k);
    return index;
}

/** The old rule, keyed by path: a tombstone newer than the item (when it was added here) means it was removed elsewhere. */
export const removedElsewhere = ({ path, itemTime = 0, index }) => (index.get(foldPath(path)) || 0) > itemTime;

/** Records a deletion. A second deletion of the same path keeps the later time. A rename is delete-old plus add-new, so only the old path gets one. */
export const recordDeletion = (store, path, { now = Date.now() } = {}) => updateRecord(store, 'tombstone', tombstoneFileStem(path), () => newTombstone(path, now), (d) => {
    d.deletedAt = Math.max(d.deletedAt, now, (d.restoredAt || 0) + 1);
    return d;
});

/** Marks a deleted path as in use again (a song moved to it). The record stays, so the mark reaches the other copies. No record here: nothing is written. */
export async function recordRestore(store, path, { now = Date.now() } = {}) {
    const stem = tombstoneFileStem(path);
    if (!(await readRecord(store, 'tombstone', stem))) return false;
    await updateRecord(store, 'tombstone', stem, () => newTombstone(path, now), (d) => {
        d.restoredAt = Math.max(d.restoredAt || 0, d.deletedAt, now);
        return d;
    });
    return true;
}

/**
 * Deletes the tombstone files older than the limit. Only well-formed files are removed; an unreadable one is reported and stays.
 * A file changed since it was listed (ifVersion) is skipped. Returns { kept, pruned: [path], skipped: [path], unreadable, other }.
 */
export async function pruneTombstoneFiles(store, { now = Date.now(), maxAgeDays = TOMBSTONE_MAX_AGE_DAYS } = {}) {
    const { records, unreadable, other } = await listRecords(store, 'tombstone');
    const good = records.filter((r) => !r.readOnly && r.problems.length === 0);
    const horizon = now - maxAgeDays * DAY;
    const pruned = [], skipped = [], kept = [];
    for (const r of good) {
        if (r.doc.deletedAt >= horizon) { kept.push(r.doc); continue; }
        try { await store.delete(r.path, { ifVersion: r.version }); pruned.push(r.path); } catch (err) {
            if (!(err instanceof ConflictError)) throw err;
            skipped.push(r.path);
        }
    }
    // Records with problems are neither kept as usable nor pruned; they are listed for upkeep.
    const flagged = records.filter((r) => r.readOnly || r.problems.length).map((r) => ({ path: r.path, problems: r.problems }));
    return { kept, pruned, skipped, unreadable: [...unreadable.filter((u) => !flagged.some((f) => f.path === u.path)), ...flagged], other };
}

/** Every stored tombstone that can be used, for the rule and the index. */
export async function readTombstones(store) {
    const { records, unreadable, other } = await listRecords(store, 'tombstone');
    return { docs: records.filter((r) => !r.readOnly && r.problems.length === 0).map((r) => r.doc), unreadable, other };
}

/**
 * Recents files other devices have not touched for `idleDays`, for the upkeep list. Never removes anything. `ownDevice` is never listed.
 * Idle time is the later of the file's own updatedAt and its newest open (the store's modified time only when the file has neither, since a sync or copy bumps it). Unreadable files are listed too.
 * Returns [{ path, device, lastActiveAt, idleDays, readable }], longest idle first.
 */
export async function findIdleDeviceFiles(store, { now = Date.now(), idleDays = DEVICE_IDLE_DAYS, ownDevice = null } = {}) {
    const { records, unreadable } = await listRecords(store, 'recents');
    const rows = [];
    for (const r of records) {
        if (ownDevice !== null && r.doc.device === ownDevice) continue;
        let times = [r.doc.updatedAt, ...r.doc.entries.map((e) => e.openedAt)].filter((t) => typeof t === 'number' && Number.isFinite(t));
        if (!times.length && toMs(r.modifiedTime) !== null) times = [toMs(r.modifiedTime)];      // the store's time only when the file says nothing: syncs and copies bump it
        rows.push({ path: r.path, device: r.doc.device, lastActiveAt: times.length ? Math.max(...times) : 0, readable: true });
    }
    for (const u of unreadable) {
        if (records.some((r) => r.path === u.path)) continue;
        rows.push({ path: u.path, device: null, lastActiveAt: toMs(u.modifiedTime) ?? 0, readable: false });
    }
    return rows
        .map((r) => ({ ...r, idleDays: Math.floor((now - r.lastActiveAt) / DAY) }))
        .filter((r) => r.idleDays >= idleDays)
        .sort((a, b) => b.idleDays - a.idleDays || (a.path < b.path ? -1 : 1));
}
