// storage/treeBackup.js
// Backup and restore of the folder library (plan: song-folder-library-plan.md, wiring step 6). Pure with respect to the app: it works
// on any store that follows contract.js, so the tests use memoryStore. Nothing here runs unless a caller with the folder-library flag on
// calls it; the flag key is device-local and is never in a backup.
//
//   collectTree(store, { device, keep })  every file of the tree to put in a backup: the song and book folders with their files,
//                                         and `_library/` (setlists, pins, tombstones, kept-file records, and THIS device's recents file).
//                                         { files: [{ path, size, sha256, data }], skipped: [{ path, reason }] }
//   restoreTree(store, entries, read, o)  writes them back into a store, create-only: a file that is already there is never replaced.
//
// Policy (decided in the plan, see "Library records"): recents are per device and only that device writes its own file, so a backup
// carries this device's file only; another device's file is skipped. A restore is create-only and verified: every file is checked against
// the size and sha256 the backup recorded, written with ifVersion null (so it cannot overwrite a file that appeared meanwhile), and
// checked again in the store (size always, content hash up to `verifyHashMax` bytes); a copy that does not verify is removed again.
// A file that is already there and equal is "unchanged"; one that differs is "kept" and reported, never replaced. Settings are not in the
// tree: they do not sync and the existing profile document carries the ones a backup keeps.
import { checkStorePath, ConflictError, NotFoundError, writeChunks } from './contract.js';
import { createSha256 } from './sha256Stream.js';
import { tee, hashStored } from './streamFiles.js';
import { sha256 } from '../mpak/core/index.js';
import { LIBRARY_DIR, recordPath, deviceFileStem } from './libraryRecords.js';
import { isInvisibleFile, foldName } from './layoutNames.js';

/** Top-level names of the old sync-store layout: they are not part of the song tree and have their own backup parts. */
export const TREE_BACKUP_EXCLUDED_TOP = Object.freeze(['packs', 'blobs', 'manifests', 'soundfonts', 'classtab', 'library.json', 'tombstones.json']);
const RECENTS_DIR = `${LIBRARY_DIR}/recents/`;

const top = (path) => path.slice(0, path.indexOf('/') === -1 ? path.length : path.indexOf('/'));
const foldPath = (path) => path.split('/').map(foldName).join('/');

/** Why a store path is not part of a tree backup, or null when it is. `ownRecents` is the path of this device's recents file. */
export function treeSkipReason(path, { ownRecents = null } = {}) {
    if (isInvisibleFile(path)) return 'a system file';
    if (TREE_BACKUP_EXCLUDED_TOP.includes(top(path))) return 'not part of the song tree';
    if (path.startsWith(RECENTS_DIR) && path !== ownRecents) return "another device's recents";
    return null;
}

/**
 * Reads every file the backup carries. `keep(path, bytes)` may move the bytes to disk (the caller's spool) and return what the backup writer should
 * hold instead (bytes or a Blob); the hash and size are taken here, from the bytes, never from the listing.
 * A file that cannot be read is skipped with its reason (the rest of the backup is still made).
 */
export async function collectTree(store, { device = null, keep = async (_p, bytes) => bytes, onProgress = () => {} } = {}) {
    const ownRecents = device ? recordPath('recents', deviceFileStem(device)) : null;
    const listed = (await store.list('')).sort((a, b) => (a.path < b.path ? -1 : 1));
    const files = [], skipped = [];
    let n = 0;
    for (const entry of listed) {
        const why = treeSkipReason(entry.path, { ownRecents });
        if (why) { skipped.push({ path: entry.path, reason: why }); continue; }
        onProgress({ phase: 'tree', current: ++n, total: listed.length, name: entry.path });
        try {
            const bytes = await store.read(entry.path);
            files.push({ path: entry.path, size: bytes.length, sha256: await sha256(bytes), data: await keep(entry.path, bytes) });
        } catch (err) { skipped.push({ path: entry.path, reason: err instanceof NotFoundError ? 'removed while the backup was made' : err.message }); }
    }
    return { files, skipped };
}

// Files that describe a folder go after the files they describe, and `_library/` last, so a restore that stops half way leaves
// folders that read as songs without a description rather than descriptions of songs that are not there.
const orderKey = (path) => {
    if (path.startsWith(`${LIBRARY_DIR}/`)) return 3;
    return /(^|\/)(song|book|stems)\.json$/.test(path) ? 2 : 1;
};

/**
 * Restores `entries` ([{ path, size, sha256 }]) into `store`, create-only.
 * @param read   async (entry) -> bytes of that file from the backup
 * @param o.chunks         optional, async (entry) -> async iterable of the file's pieces: the file is then copied and hashed in pieces and never held whole (`read` is not used)
 * @param o.dryRun        plan only: nothing is read from the backup or written
 * @param o.verifyHashMax  bytes up to which the stored copy is read back and hashed (larger files are verified by size)
 * @param o.onProgress
 * Resolves { entries: [{ path, change: 'added' | 'unchanged' | 'kept' | 'skipped' | 'failed', direction: 'toDevice', size, reason }], counts }.
 * `kept` is a file that is already there and differs (never replaced); `skipped` is a path that cannot be restored here.
 */
export async function restoreTree(store, entries, read, { dryRun = false, verifyHashMax = 32 << 20, onProgress = () => {}, chunks = null } = {}) {
    const present = new Map();
    for (const e of await store.list('')) present.set(foldPath(e.path), e);
    const out = [];
    const note = (e, change, reason) => out.push({ path: e.path, change, direction: 'toDevice', size: e.size ?? 0, ...(reason ? { reason } : {}) });
    const sorted = [...entries].sort((a, b) => orderKey(a.path) - orderKey(b.path) || (a.path < b.path ? -1 : 1));
    let n = 0;
    for (const e of sorted) {
        onProgress({ phase: 'tree', current: ++n, total: sorted.length, name: e.path });
        try { checkStorePath(e.path); } catch (err) { note(e, 'skipped', err.message); continue; }
        const why = e.path.startsWith(RECENTS_DIR) ? null : treeSkipReason(e.path);
        if (why) { note(e, 'skipped', why); continue; }
        const there = present.get(foldPath(e.path));
        if (there && there.path !== e.path) { note(e, 'skipped', `a file whose name differs only in case is here (${there.path})`); continue; }
        if (there) {
            if (dryRun) { note(e, there.size === e.size ? 'unchanged' : 'kept', there.size === e.size ? undefined : 'a different file is already here'); continue; }
            let equal = false;
            if (there.size === e.size) { try { equal = (chunks ? (await hashStored(store, e.path)).sha256 : await sha256(await store.read(e.path))) === e.sha256; } catch { equal = false; } }
            if (equal) note(e, 'unchanged'); else note(e, 'kept', 'a different file is already here, so it was not replaced');
            continue;
        }
        if (dryRun) { note(e, 'added'); continue; }
        try {
            if (chunks) {
                // streaming: hashed on the way in, then the copy is read back in pieces; a source that does not match is removed again like any copy that fails
                const h = createSha256(), counter = { size: 0 };
                let written;
                try { written = await writeChunks(store, e.path, tee(await chunks(e), h, counter), { ifVersion: null }); } catch (err) {
                    if (err instanceof ConflictError) { note(e, 'kept', 'a file appeared here while restoring, so it was not replaced'); continue; }
                    throw err;
                }
                const undo = async (reason) => { await store.delete(e.path, { ifVersion: written.version }).catch(() => {}); note(e, 'failed', reason); };
                if (counter.size !== e.size || h.digest() !== e.sha256) { await undo('the file in the backup is damaged'); continue; }
                const back = await store.stat(e.path);
                let ok = !!back && back.size === e.size;
                if (ok && e.size <= verifyHashMax) { try { ok = (await hashStored(store, e.path)).sha256 === e.sha256; } catch { ok = false; } }
                if (!ok) { await undo('the copy could not be verified and was removed'); continue; }
                present.set(foldPath(e.path), { path: e.path, size: e.size });
                note(e, 'added');
                continue;
            }
            const bytes = await read(e);
            if (bytes.length !== e.size || (await sha256(bytes)) !== e.sha256) { note(e, 'failed', 'the file in the backup is damaged'); continue; }
            let written;
            try { written = await store.write(e.path, bytes, { ifVersion: null }); } catch (err) {
                if (err instanceof ConflictError) { note(e, 'kept', 'a file appeared here while restoring, so it was not replaced'); continue; }
                throw err;
            }
            const back = await store.stat(e.path);
            let ok = !!back && back.size === e.size;
            if (ok && e.size <= verifyHashMax) { try { ok = (await sha256(await store.read(e.path))) === e.sha256; } catch { ok = false; } }
            if (!ok) {
                // the copy is ours (written with ifVersion null), so removing it cannot take anything the person had
                await store.delete(e.path, { ifVersion: written.version }).catch(() => {});
                note(e, 'failed', 'the copy could not be verified and was removed');
                continue;
            }
            present.set(foldPath(e.path), { path: e.path, size: e.size });
            note(e, 'added');
        } catch (err) { note(e, 'failed', err.message); }
    }
    const counts = { added: 0, unchanged: 0, kept: 0, skipped: 0, failed: 0 };
    for (const r of out) counts[r.change]++;
    return { entries: out, counts };
}
