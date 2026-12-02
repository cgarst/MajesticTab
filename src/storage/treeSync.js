// storage/treeSync.js
// Sync of the folder library tree between two stores that follow contract.js (this device's library store and a remote one), wiring step 6.
// Pure with respect to the app: the tests use a pair of memoryStores. Nothing here runs unless a caller calls it, and
// nothing touches the existing pack sync (storage/packSync.js); settings never sync and are not in the tree.
//
// How it decides (per file, from the two listings and the baseline this device kept from the last sync of this location):
//   baseline[path] = { l, r, size, base? }   the local and remote version at the last sync; `base` is the text of a small mergeable JSON file as it was then
//   only here changed              -> upload      only there changed -> download      neither -> nothing
//   removed here, unchanged there  -> remove there (removing a song asks for no confirmation; decided)      removed there, unchanged here -> remove here
//   removed on one side, changed on the other -> the change wins and is sent again, reported as a conflict (nothing is lost)
//   both changed, or both present with no baseline and different bytes:
//       song.json and the `_library/` records -> the existing merge (three-way with the kept base, two-way without), written to both sides
//       every other file -> BOTH are kept: the smaller sha256 keeps the path on both sides, the other copy is written beside it as
//       "<name> (conflict <8 hex>)<ext>" on both sides, so two devices that meet decide the same way and nothing is dropped
//   a file on one side only with no baseline whose song has a deletion record newer than the file -> not copied (reported "skipped"); never deleted
// Every write is conditional (ifVersion) and checked afterwards (size); a failed file stays in the plan for the next sync.
// A sync that would change more than 20 songs does not run by itself: manual sync shows the list and asks, auto sync pauses (syncGate).
import { checkStorePath, ConflictError, NotFoundError, textDecoder } from './contract.js';
import { sha256 } from '../mpak/core/index.js';
import { isInvisibleFile, foldName } from './layoutNames.js';
import { TREE_BACKUP_EXCLUDED_TOP } from './treeBackup.js';
import { parseSongJson, serializeSongJson, mergeSongJson } from './songJson.js';
import { KINDS, LIBRARY_DIR, pinIdentity } from './libraryRecords.js';
import { readTombstones, tombstoneIndex } from './libraryTombstones.js';
import { CONVERSION_MARKER_PATH } from './conversionMarker.js';
import { PROVIDERS_PATH, parseProviders, serializeProviders, mergeProviders, fontIdOfPath, isFontFilePath } from './librarySettings.js';
import { buildCopySources, COPY_MIN_BYTES, COPY_PLAN_MIN_BYTES } from './cloudCopy.js';

export const SYNC_PREVIEW_SONGS = 20;
/** Mergeable JSON files up to this size keep their text in the baseline, as the base of the next three-way merge (a few KB each). */
export const BASE_TEXT_MAX = 256 << 10;

const encoder = new TextEncoder();
const dirOf = (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
const nameOf = (p) => p.slice(p.lastIndexOf('/') + 1);
const foldPath = (p) => p.split('/').map(foldName).join('/');
const toMs = (t) => { const n = typeof t === 'number' ? t : Date.parse(t); return Number.isFinite(n) ? n : null; };

export const emptyBaseline = () => ({ at: 0, files: {} });
/**
 * Online-only (decided 2026-11-28: "Keep all files on device" off, as for the old library): a file this device keeps in the cloud only has
 * `l: CLOUD_ONLY` in the baseline and no bytes here. The baseline is the one record of it: the planner always takes such a file as present here
 * and unchanged, so its absence never becomes a deletion in the cloud. Losing the baseline loses the mark too, and a file with no baseline is
 * only ever downloaded, never removed.
 */
export const CLOUD_ONLY = 'cloud-only';
export const isCloudOnly = (baseline, path) => baseline?.files?.[path]?.l === CLOUD_ONLY;
/** A listing entry of the library's view for a cloud-only file: version `cloud-only:<cloud version>`, so it changes when the cloud copy does. */
export const cloudOnlyVersion = (r) => `${CLOUD_ONLY}:${r ?? ''}`;
export const isCloudOnlyVersion = (v) => typeof v === 'string' && (v === CLOUD_ONLY || v.startsWith(`${CLOUD_ONLY}:`));
/** Where this device keeps the baseline of one sync location (folderLibrary's cache table, this device only). */
export const treeBaselineKey = (location) => `treeSync:${location}`;
/** The cache key that names the location whose baseline the library's cloud-only view reads (folderLibrary.js; the conversion sets it when it copies recordings in the cloud). */
export const TREE_CURRENT_KEY = 'treeSync:current';

/** Why a path is not synced as part of the tree, or null. (The old sync layout's folders share a remote with the tree and are not touched here.) */
export function syncSkipReason(path) {
    if (isInvisibleFile(path)) return 'a system file';
    // the cloud's conversion marker (conversionMarker.js) is read and written on the cloud side only: a device's copy would be re-sent or kept twice
    if (path === CONVERSION_MARKER_PATH) return 'the conversion marker, kept in the cloud only';
    if (TREE_BACKUP_EXCLUDED_TOP.includes(path.split('/')[0])) return 'not part of the song tree';
    // the old layout's own top-level files, which share the location: store.json (what the location holds) and profile.json (its settings and
    // SoundFont list, read by older versions of the app) are never taken into the song tree nor written from it
    if (path === 'store.json' || path === 'profile.json') return 'a file of the old library in the same location';
    return null;
}

const RECORD_DIRS = { setlists: 'setlist', recents: 'recents', pins: 'pin', tombstones: 'tombstone', ignored: 'ignore' };

/** How a file that changed on both sides is combined: { kind: 'song' | <library record kind> } or null (keep both). */
export function mergeKindOf(path) {
    if (/(^|\/)song\.json$/.test(path)) return { kind: 'song' };
    if (path === PROVIDERS_PATH) return { kind: 'providers' };   // the search providers (librarySettings.js): merged entry by entry, deletions kept
    const m = path.match(new RegExp(`^${LIBRARY_DIR}/([^/]+)/[^/]+\\.json$`));
    return m && RECORD_DIRS[m[1]] ? { kind: RECORD_DIRS[m[1]] } : null;
}
const opsOf = (kind) => (kind === 'song' ? { parse: parseSongJson, serialize: serializeSongJson, merge: mergeSongJson }
    : kind === 'providers' ? { parse: parseProviders, serialize: serializeProviders, merge: mergeProviders }
    : { parse: KINDS[kind].parse, serialize: KINDS[kind].serialize, merge: KINDS[kind].merge });
const identityOf = (kind, doc) => {
    if (kind === 'song' || kind === 'providers') return '';
    if (kind === 'pin') return pinIdentity(doc);
    if (kind === 'tombstone' || kind === 'ignore') return String(doc.path).normalize('NFC').toLowerCase();
    if (kind === 'setlist') return doc.id;
    return doc.device;
};

/** The name of the second copy of a file that changed on both sides: "x.gp5" and a sha become "x (conflict 1a2b3c4d).gp5". */
export function conflictName(path, sha) {
    const name = nameOf(path), dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    const dir = dirOf(path);
    return `${dir ? `${dir}/` : ''}${stem} (conflict ${sha.slice(0, 8)})${ext}`;
}

/** The song folder a path belongs to, for grouping and counting: the longest of `songRoots` that holds it, else its folder without a trailing sync/ . */
export function songOfPath(path, songRoots = null) {
    if (path.startsWith(`${LIBRARY_DIR}/`)) return LIBRARY_DIR;
    if (songRoots) { let best = null; for (const r of songRoots) if (path.startsWith(`${r}/`) && (!best || r.length > best.length)) best = r; if (best) return best; }
    let d = dirOf(path);
    if (d.endsWith('/sync')) d = d.slice(0, -5);
    return d || path;
}

/** Deletion records of one or two stores as a Map (folded song path -> deletedAt, the newest wins), see libraryTombstones.js. */
export async function readTombstoneIndex(...stores) {
    const docs = [];
    for (const s of stores) { try { docs.push(...(await readTombstones(s)).docs); } catch { /* an unreadable record file only means no deletion is known from it */ } }
    return tombstoneIndex(docs);
}
/** True when a folder above `path` has a deletion record newer than `modifiedTime` (unknown time: never). */
export function removedByRecord(path, modifiedTime, index) {
    const at = toMs(modifiedTime);
    if (at === null || !index?.size) return false;
    const parts = path.split('/');
    for (let n = parts.length - 1; n >= 1; n--) if ((index.get(foldPath(parts.slice(0, n).join('/'))) || 0) > at) return true;
    return false;
}

/**
 * The per-file plan. Pure.
 * @param local, remote   listings: [{ path, size, version, modifiedTime }]
 * @param baseline        { files: { path: { l, r, size, base? } } } from the last sync of this location (emptyBaseline() the first time)
 * @param tombstones      Map from readTombstoneIndex
 * @returns { items: [{ path, action, change, direction, size, reason?, local?, remote?, base?, maybe? }] }
 *   action: upload | download | merge | delete-local | delete-remote | compare | skip | note (only the record takes the store's current version).  `compare` is "both here, no baseline": the apply step finds out whether they are equal.
 */
export function planTreeSync({ local = [], remote = [], baseline = emptyBaseline(), tombstones = new Map(), onlineOnly = null } = {}) {
    const L = new Map(), R = new Map();
    for (const e of local) if (!syncSkipReason(e.path) && !e.cloudOnly && !isCloudOnlyVersion(e.version)) L.set(e.path, e);   // a listing that shows cloud-only files (the library's view) is the device's bytes only here
    for (const e of remote) if (!syncSkipReason(e.path)) R.set(e.path, e);
    const base = baseline?.files || {};
    // a file kept in the cloud only is here, unchanged (never "removed here")
    for (const [path, b] of Object.entries(base)) if (b?.l === CLOUD_ONLY && !L.has(path)) L.set(path, { path, size: b.size || 0, version: CLOUD_ONLY, cloudOnly: true });
    const paths = new Set([...L.keys(), ...R.keys(), ...Object.keys(base)]);
    const items = [];
    const item = (path, action, change, direction, size, extra = {}) => items.push({ path, action, change, direction, size: size ?? 0, ...extra });
    for (const path of [...paths].sort()) {
        const l = L.get(path), r = R.get(path), b = base[path];
        const before = items.length;
        planPath(path, l, r, b);
        // a record that names the cloud file by a version the store still accepts (Drive's counter, before it reported checksums): nothing moves,
        // the record takes the current version, so a later move of the counter is not taken for a change
        if (items.length === before && b && r && r.version !== b.r && r.legacyVersion === b.r) item(path, 'note', 'none', 'toDevice', 0, { remote: r, base: b });
    }
    function planPath(path, l, r, b) {
        if (!l && !r) { items.push({ path, action: 'forget', change: 'none', direction: 'toDevice', size: 0 }); return; }   // gone on both sides: only the baseline entry goes
        if (!b) {
            if (l && r) { item(path, 'compare', 'merged', 'toDevice', Math.max(l.size, r.size), { local: l, remote: r, maybe: true }); return; }
            const only = l || r;
            if (removedByRecord(path, only.modifiedTime, tombstones)) { item(path, 'skip', 'skipped', l ? 'toCloud' : 'toDevice', only.size, { reason: 'a deletion record for its song is newer, so it was not copied' }); return; }
            item(path, l ? 'upload' : 'download', 'added', l ? 'toCloud' : 'toDevice', only.size, { local: l, remote: r });
            return;
        }
        const lChanged = !!l && l.version !== b.l, rChanged = !!r && r.version !== b.r && r.legacyVersion !== b.r;   // a record holding Drive's counter while it has not moved: unchanged
        if (l && r) {
            if (lChanged && rChanged) item(path, 'merge', 'merged', 'toDevice', Math.max(l.size, r.size), { local: l, remote: r, base: b, reason: 'changed on both sides' });
            else if (lChanged) item(path, 'upload', 'changed', 'toCloud', l.size, { local: l, remote: r, base: b });
            else if (rChanged) item(path, 'download', 'changed', 'toDevice', r.size, { local: l, remote: r, base: b });
            // a cloud-only file this device now keeps (pinned, in a setlist, or "Keep all files on device" on): its bytes come down
            else if (l.cloudOnly && (!onlineOnly || onlineOnly.keep(path, r.size))) item(path, 'download', 'kept', 'toDevice', r.size, { local: l, remote: r, base: b, reason: 'kept on this device' });
            return;
        }
        if (!l) {   // removed here
            if (rChanged) item(path, 'download', 'conflict', 'toDevice', r.size, { remote: r, base: b, reason: 'removed here but changed in the cloud, received again' });
            else item(path, 'delete-remote', 'removed', 'toCloud', r.size, { remote: r, base: b });
            return;
        }
        if (lChanged) item(path, 'upload', 'conflict', 'toCloud', l.size, { local: l, base: b, reason: 'removed in the cloud but changed here, sent again' });
        else item(path, 'delete-local', 'removed', 'toDevice', l.size, { local: l, base: b });
    }
    // online-only: a download of a file this device does not keep only records it in the baseline (applyOne), so the plan says so too. Its preview
    // then reads "kept in the cloud until it is opened" instead of a download, e.g. a cloud copy whose Drive version counter moved on after it was made.
    if (onlineOnly) for (const it of items) {
        if (it.action !== 'download' || (it.local && !it.local.cloudOnly) || onlineOnly.keep(it.path, it.remote?.size)) continue;
        // a file already kept in the cloud only whose cloud copy moved on (a recording: nothing here caches it) changes only its record, so it is a silent note
        if (it.local?.cloudOnly && it.base && onlineOnly.cached && !onlineOnly.cached(it.path)) { it.action = 'note'; it.change = 'none'; it.size = 0; continue; }
        it.cloudOnly = true;
    }
    return { items };
}

/**
 * Songs a plan would change, and what to do about it (plan "Sync feedback"): more than `limit` songs changed needs a confirmation by hand, and auto sync
 * pauses instead (applies nothing, notifies). `_library/` records and skipped files do not count as songs.
 * @returns { songs, over, action: 'apply' | 'confirm' | 'pause' }
 */
export function syncGate(plan, { auto = false, limit = SYNC_PREVIEW_SONGS, songRoots = null } = {}) {
    const songs = new Set();
    for (const it of plan.items) {
        if (['forget', 'skip', 'note'].includes(it.action) || it.path.startsWith(`${LIBRARY_DIR}/`)) continue;
        songs.add(songOfPath(it.path, songRoots));
    }
    const over = songs.size > limit;
    return { songs: songs.size, over, action: !over ? 'apply' : auto ? 'pause' : 'confirm' };
}

// ---- applying ----------------------------------------------------------------------------------------------------------

const APPLY_CONCURRENCY = 4;

async function checkedWrite(store, path, bytes, ifVersion) {
    const { version } = await store.write(path, bytes, { ifVersion });
    const back = await store.stat(path);
    if (!back || back.size !== bytes.length) {
        throw new Error(`${path} was not stored correctly (${back ? `${back.size} of ${bytes.length} bytes` : 'missing'}), it is tried again next time`);
    }
    return back.version || version;
}
/**
 * Copy in the cloud (cloudCopy.js): a new file whose bytes the old layout in `remote` already holds is copied there on the service's side. The
 * copy is checked (its size, and the service's content hashes of source and copy where it reports them); anything else (no source, an error, a
 * mismatch) and the file is uploaded as usual, over a bad copy if one was left. Resolves the version, or null when it fell back.
 */
async function tryCopy(it, { remote, bytes, copySources }) {
    if (!copySources || typeof remote.copy !== 'function' || it.remote || bytes.length < COPY_MIN_BYTES) return null;
    let src;
    try {
        const index = await copySources();
        src = index?.get(await sha256(bytes));
        const fontId = fontIdOfPath(it.path);
        if (!src && fontId && isFontFilePath(it.path)) src = index?.fonts?.get(fontId);   // a SoundFont: the old layout's copy of the same id
    } catch { return null; }
    if (!src || src.size !== bytes.length || src.path === it.path) return null;
    try {
        const out = await remote.copy(src.path, it.path, { ifVersion: null });
        const back = await remote.stat(it.path);
        if (!back || back.size !== bytes.length) throw new Error('the copy has another size');
        if (out?.contentHash && out?.sourceHash && out.contentHash !== out.sourceHash) throw new Error('the copy has another content hash');
        it.copied = src.path;
        return back.version || out.version;
    } catch { return null; }
}

async function checkedDelete(store, path, ifVersion) {
    await store.delete(path, { ifVersion });
    if (await store.stat(path)) throw new Error(`${path} was not removed, it is tried again next time`);
}
const textOf = (bytes) => textDecoder.decode(bytes);
const keepBase = (path, bytes) => (mergeKindOf(path) && bytes.length <= BASE_TEXT_MAX ? { base: textOf(bytes) } : {});

/** Combines two copies of a song.json or a library record. Returns { text } to write, or { why } when they must be kept as two files. */
/** Combines two copies of a mergeable JSON file (song.json, `_library/` records); `baseText` null is a two-way merge. { text } or { why } when they cannot be combined. */
export function mergeTexts(path, localText, remoteText, baseText) {
    const { kind } = mergeKindOf(path);
    const ops = opsOf(kind);
    let l, r, b = null;
    try { l = ops.parse(localText); r = ops.parse(remoteText); } catch { return { why: 'a copy cannot be read' }; }
    if (!l.doc || !r.doc || l.readOnly || r.readOnly) return { why: 'a copy is from a newer version of the app, so it was not rewritten' };
    if (identityOf(kind, l.doc) !== identityOf(kind, r.doc)) return { why: 'the two files are about different things' };
    if (baseText) { try { const p = ops.parse(baseText); b = p.doc && !p.readOnly ? p.doc : null; } catch { b = null; } }
    return { text: ops.serialize(ops.merge(b, l.doc, r.doc)) };
}

/**
 * Applies a plan. Never throws for one file: a failure is that file's item (`ok: false`, `reason`) and the baseline keeps its old entry for it.
 * Returns { items: [{ ...planned, ok, reason?, size, ... }], baseline }.
 */
export async function applyTreeSync(plan, { local, remote, baseline = emptyBaseline(), now = Date.now(), onProgress = () => {}, shouldStop = () => false, onlineOnly = null, copySources = null } = {}) {
    const files = { ...(baseline.files || {}) };
    const done = [];
    let n = 0, fetched = 0;
    // `fetched` of `fetchTotal`: the files that move bytes, without the ones online-only only records as kept in the cloud (a preview: one may still come down)
    const moves = (it) => !it.cloudOnly && it.action !== 'note' && it.action !== 'forget';
    const fetchTotal = plan.items.filter(moves).length;
    const total = plan.items.length;
    // `current` and `fetched` count the files finished; `name` is the one being worked on. A last event (no name) says all are finished, so a
    // large last file reads "9 of 10" while it is still coming down, not "10 of 10".
    // A few files at a time: each one waits on several round trips to the cloud, so one by one a library of small files takes minutes.
    // Results keep the plan's order. A stop lets the files already started finish and starts no more.
    const results = new Array(total);
    let next = 0;
    let stopped = false;
    const worker = async () => {
        for (;;) {
            // a stop between files: what was applied keeps its baseline entry, the rest is planned again by the next sync
            if (shouldStop()) { stopped = true; return; }
            if (next >= total) return;
            const at = next++;
            const planned = plan.items[at];
            onProgress({ phase: 'files', current: n++, total, name: planned.path, fetched, fetchTotal });
            if (moves(planned)) fetched++;
            const it = { ...planned };
            try {
                await applyOne(it, { local, remote, files, onlineOnly, copySources });
                it.ok = true;
            } catch (err) {
                it.ok = false;
                it.reason = err instanceof ConflictError ? 'changed while syncing, it is tried again next time' : (err.message || 'unknown error');
            }
            results[at] = it;
        }
    };
    await Promise.all(Array.from({ length: Math.min(APPLY_CONCURRENCY, total) }, worker));
    for (const it of results) if (it) done.push(it);
    if (stopped) return { items: done, baseline: { at: now, files }, stopped: true };
    if (total) onProgress({ phase: 'files', current: total, total, name: '', fetched, fetchTotal });
    return { items: done, baseline: { at: now, files } };
}

async function applyOne(it, { local, remote, files, onlineOnly = null, copySources = null }) {
    const { path } = it;
    checkStorePath(path);
    if (it.action === 'forget') { delete files[path]; return; }
    if (it.action === 'note') { files[path] = { ...files[path], r: it.remote.version, ...(files[path]?.l === CLOUD_ONLY ? { size: it.remote.size } : {}) }; return; }   // only the record changes: the store's current name for the same version
    if (it.action === 'skip') return;
    if (it.action === 'upload') {
        const bytes = await local.read(path);
        let rv = await tryCopy(it, { remote, bytes, copySources });
        if (rv === null) {
            // a copy that was made but failed its check is in the way: the upload replaces it
            const left = !it.remote && copySources && typeof remote.copy === 'function' ? await remote.stat(path).catch(() => null) : null;
            rv = await checkedWrite(remote, path, bytes, it.remote ? it.remote.version : (left ? left.version : null));
        }
        const lv = (await local.stat(path))?.version ?? it.local.version;
        files[path] = { l: lv, r: rv, size: bytes.length, ...keepBase(path, bytes) };
        it.size = bytes.length;
        return;
    }
    if (it.action === 'download') {
        // online-only: a file with no bytes here that this device does not keep stays in the cloud; only the baseline records it
        if (onlineOnly && (!it.local || it.local.cloudOnly) && !onlineOnly.keep(path, it.remote.size)) {
            files[path] = { l: CLOUD_ONLY, r: it.remote.version, size: it.remote.size };
            it.cloudOnly = true; it.size = 0;
            return;
        }
        it.cloudOnly = false;   // the bytes come down after all (the plan's mark was a preview)
        const bytes = await remote.read(path);
        const lv = await checkedWrite(local, path, bytes, it.local && !it.local.cloudOnly ? it.local.version : null);
        const rv = (await remote.stat(path))?.version ?? it.remote.version;
        files[path] = { l: lv, r: rv, size: bytes.length, ...keepBase(path, bytes) };
        it.size = bytes.length;
        return;
    }
    if (it.action === 'delete-remote') { await checkedDelete(remote, path, it.remote.version); delete files[path]; return; }
    if (it.action === 'delete-local') { if (!it.local.cloudOnly) await checkedDelete(local, path, it.local.version); delete files[path]; return; }   // removed in the cloud: a cloud-only file has nothing here to remove
    // merge and compare: both sides have the file and it is not known to be the same
    const [lb, rb] = await Promise.all([local.read(path), remote.read(path)]);
    const [ls, rs] = [await sha256(lb), await sha256(rb)];
    const lStat = await local.stat(path), rStat = await remote.stat(path);
    if (!lStat || !rStat) throw new NotFoundError(`${path} went away while syncing`);
    if (ls === rs) {   // the same bytes: nothing to write
        files[path] = { l: lStat.version, r: rStat.version, size: lb.length, ...keepBase(path, lb) };
        it.action = 'compare'; it.change = 'unchanged'; it.equal = true; it.size = lb.length;
        return;
    }
    if (mergeKindOf(path)) {
        const m = mergeTexts(path, textOf(lb), textOf(rb), it.base?.base ?? null);
        if (m.text !== undefined) {
            const out = encoder.encode(m.text);
            const mh = await sha256(out);
            let lv = lStat.version, rv = rStat.version;
            if (mh !== ls) lv = await checkedWrite(local, path, out, lStat.version);
            if (mh !== rs) rv = await checkedWrite(remote, path, out, rStat.version);
            files[path] = { l: lv, r: rv, size: out.length, base: m.text };
            it.action = 'merge'; it.change = 'merged'; it.size = out.length; it.sentBack = mh !== rs; it.direction = mh !== ls ? 'toDevice' : 'toCloud';
            it.reason = 'changed on both sides, combined';
            return;
        }
        it.mergeRefused = m.why;
    }
    // keep both: the smaller hash keeps the path on both sides, the other copy is written beside it on both sides
    const keeper = ls < rs ? { bytes: lb, sha: ls } : { bytes: rb, sha: rs };
    const loser = ls < rs ? { bytes: rb, sha: rs } : { bytes: lb, sha: ls };
    const copy = conflictName(path, loser.sha);
    await ensureCopy(local, copy, loser.bytes);
    await ensureCopy(remote, copy, loser.bytes);
    let lv = lStat.version, rv = rStat.version;
    if (ls !== keeper.sha) lv = await checkedWrite(local, path, keeper.bytes, lStat.version);
    if (rs !== keeper.sha) rv = await checkedWrite(remote, path, keeper.bytes, rStat.version);
    const copyL = await local.stat(copy), copyR = await remote.stat(copy);
    files[path] = { l: lv, r: rv, size: keeper.bytes.length, ...keepBase(path, keeper.bytes) };
    files[copy] = { l: copyL.version, r: copyR.version, size: loser.bytes.length };
    it.action = 'merge'; it.change = 'conflict'; it.direction = 'toDevice'; it.copy = copy;
    it.reason = `changed on both sides${it.mergeRefused ? ` (${it.mergeRefused})` : ''}, both kept: the other copy is "${nameOf(copy)}"`;
}

async function ensureCopy(store, path, bytes) {
    const there = await store.stat(path);
    if (there && there.size === bytes.length && (await sha256(await store.read(path))) === (await sha256(bytes))) return;
    await checkedWrite(store, path, bytes, there ? there.version : null);
}

// ---- the whole run ---------------------------------------------------------------------------------------------------

/**
 * One sync of the tree: list both sides, plan, check the gate, apply, and build the report.
 * @param o.auto        an automatic run: over the limit it pauses (nothing applied) instead of asking
 * @param o.confirmed   a manual run the person confirmed after seeing the list
 * @param o.songRoots   the song folders (reconcile's roots), to count songs exactly
 * Resolves { status: 'done' | 'paused' | 'needs-confirm', plan, gate, report, baseline }. `baseline` is what to save (the old one unless something was applied).
 */
export async function runTreeSync({ local, remote, baseline = emptyBaseline(), auto = false, confirmed = false, songRoots = null, now = Date.now(), target = '', onProgress, shouldStop, onlineOnly = null, copyInCloud = true } = {}) {
    const [l, r] = [await local.list(''), await remote.list('')];
    const tombstones = await readTombstoneIndex(local, remote);
    const plan = planTreeSync({ local: l, remote: r, baseline, tombstones, onlineOnly });
    const gate = syncGate(plan, { auto, songRoots });
    const source = auto ? 'auto' : 'manual';
    if (gate.action === 'pause') return { status: 'paused', plan, gate, baseline, report: buildTreeSyncReport(plan, { at: now, source, target, planned: true, songRoots }) };
    if (gate.action === 'confirm' && !confirmed) return { status: 'needs-confirm', plan, gate, baseline, report: buildTreeSyncReport(plan, { at: now, source, target, planned: true, songRoots }) };
    // copy in the cloud: when this sync sends a lot of new files (the first upload of a converted library), what the old layout already holds is
    // copied there instead of uploaded; the index of it is read once, on the first upload that could use it
    let copySources = null;
    if (copyInCloud && typeof remote.copy === 'function') {
        const newBytes = plan.items.filter((i) => i.action === 'upload' && !i.remote && i.size >= COPY_MIN_BYTES).reduce((n, i) => n + i.size, 0);
        if (newBytes >= COPY_PLAN_MIN_BYTES) { let index = null; copySources = () => (index ??= buildCopySources(remote).catch(() => new Map())); }
    }
    const applied = await applyTreeSync(plan, { local, remote, baseline, now, onProgress, shouldStop, onlineOnly, copySources });
    return { status: 'done', plan, gate, baseline: applied.baseline, stopped: Boolean(applied.stopped), report: buildTreeSyncReport(applied, { at: now, source, target, songRoots }) };
}

// ---- the report (plan "Sync feedback"): entries { path, change, direction, size, reason }, shaped so syncReport.js's history and view read them ----

const ACTION_TO_DIRECTION = { upload: 'toCloud', 'delete-remote': 'toCloud', download: 'toDevice', merge: 'toDevice', 'delete-local': 'toDevice' };

function entryOf(it, planned, songRoots) {
    const song = songOfPath(it.path, songRoots);
    const e = { key: song, path: it.path, name: nameOf(it.path), kind: 'file', action: it.action, change: it.change, direction: it.direction || ACTION_TO_DIRECTION[it.action] || 'toDevice', size: it.size || 0 };
    if (planned) e.planned = true;
    if (!planned && it.ok === false) { e.change = 'failed'; e.reason = it.reason || 'unknown error'; }
    else if (it.reason) e.reason = it.reason;
    if (it.sentBack) e.sentBack = true;
    if (it.copy) e.copy = it.copy;
    if (it.cloudOnly && e.change !== 'failed') { e.change = 'listed'; e.reason = 'kept in the cloud until it is opened'; }
    if (it.copied && e.change !== 'failed') { e.copied = it.copied; e.reason = 'copied in the cloud from the old library, not uploaded'; }
    return e;
}

/** Counts for the top of the report (same keys as syncReport.js, plus `skipped`). */
export function countTreeEntries(entries) {
    const c = { sent: 0, received: 0, merged: 0, removedHere: 0, removedThere: 0, conflicts: 0, failed: 0, offline: 0, listed: 0, skipped: 0 };
    for (const e of entries) {
        if (e.change === 'failed') c.failed++;
        else if (e.change === 'skipped') c.skipped++;
        else if (e.change === 'listed') c.listed++;
        else if (e.change === 'conflict') { c.conflicts++; if (e.action === 'upload') c.sent++; else if (e.action === 'download') c.received++; }
        else if (e.action === 'merge') c.merged++;
        else if (e.action === 'delete-local') c.removedHere++;
        else if (e.action === 'delete-remote') c.removedThere++;
        else if (e.action === 'upload') { c.sent++; if (e.copied) c.copied = (c.copied || 0) + 1; }
        else if (e.action === 'download') c.received++;
    }
    return c;
}

/**
 * The report of a plan (`planned: true`, nothing applied: the preview of a manual run or a paused auto sync) or of an applied plan. Entries that changed nothing
 * (forgotten baseline rows, files found equal) are left out. `songs` is the number of songs the run touched (for the "more than 20" line).
 */
export function buildTreeSyncReport(result, { at = Date.now(), source = 'manual', target = '', planned = false, songRoots = null } = {}) {
    const entries = (result.items || []).filter((i) => i.action !== 'forget' && i.action !== 'note' && !i.equal).map((i) => entryOf(i, planned, songRoots));
    const songs = new Set(entries.filter((e) => e.change !== 'skipped' && !e.path.startsWith(`${LIBRARY_DIR}/`)).map((e) => e.key)).size;
    return { at, source, target, tree: true, entries, counts: countTreeEntries(entries), songs, records: { pulled: 0, pushed: 0, removedHere: 0, removedThere: 0 }, ...(planned ? { planned: true } : {}) };
}

/** Plain words for one tree entry (sentence case); `where` names the cloud side. */
export function describeTreeEntry(e, where = 'the cloud') {
    if (e.change === 'failed') return `Could not sync (${e.reason}). Will be tried again next time`;
    if (e.change === 'skipped') return `Not copied: ${e.reason}`;
    switch (e.change) {
        case 'added': return e.direction === 'toCloud' ? `Sent to ${where}` : 'Received on this device';
        case 'changed': return e.direction === 'toCloud' ? `Updated in ${where}` : 'Updated on this device';
        case 'removed': return e.direction === 'toCloud' ? `Removed from ${where}` : 'Removed from this device';
        case 'merged': return e.sentBack ? `Combined with the copy in ${where}, result sent back` : `Combined with the copy in ${where}`;
        case 'conflict': return `Changed on both sides: ${e.reason}`;
        case 'listed': return `Kept in ${where} until it's opened`;
        default: return '';
    }
}
