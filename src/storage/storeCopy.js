// storage/storeCopy.js
// Copies a whole library from one store to another (contract.js), for moving the folder library to a new place (decided 2026-11-28: copy every file,
// check each one, and only then clear the old place). Create-only: a file the target already has with the same size and sha256 is taken as copied
// (so a stopped copy resumes), a different file at the same path stops the copy and nothing is cleared. Nothing in the source is removed here;
// `clearStore` is a separate step the caller runs only after a complete, checked copy.
import { ConflictError, readChunks, writeChunks } from './contract.js';
import { createSha256 } from './sha256Stream.js';
import { tee, hashStored } from './streamFiles.js';

// Every file goes through in pieces (contract.js readChunks / writeChunks, 1 MB each where the store streams): a whole file is never held in memory
// or sent to the app in one message. A single message of hundreds of MB crashed the desktop app's webview while its inspector was attached (dev).

/**
 * @param from, to   stores (open)
 * @param o.onProgress  ({ done, total, bytes, totalBytes, path })
 * @param o.shouldStop  () => boolean, checked between files
 * @param o.chunkSize   bytes per piece (tests)
 * @returns { ok, copied, already, total, bytes, versions, stopped?, problem?: { path, reason } }
 *   versions: Map path -> { from, to }, each file's version in the source and in the target (a move carries the sync records over with them)
 */
export async function copyStore(from, to, { onProgress = () => {}, shouldStop = () => false, chunkSize } = {}) {
    const files = (await from.list('')).sort((a, b) => (a.path < b.path ? -1 : 1));
    const there = new Map((await to.list('')).map((e) => [e.path, e]));
    const totalBytes = files.reduce((n, f) => n + (f.size || 0), 0);
    let copied = 0, already = 0, bytes = 0, done = 0;
    const versions = new Map();
    const stop = (path, reason) => ({ ok: false, problem: { path, reason }, copied, already, total: files.length, bytes });
    for (const f of files) {
        if (shouldStop()) return { ok: false, stopped: true, copied, already, total: files.length, bytes };
        let source;
        if (there.has(f.path)) {
            source = await hashStored(from, f.path, { chunkSize });
            const have = there.get(f.path);
            const same = have.size === source.size && (await hashStored(to, f.path, { chunkSize })).sha256 === source.sha256;
            if (!same) return stop(f.path, 'a different file is already there');
            already++;
            versions.set(f.path, { from: f.version, to: have.version });
        } else {
            const hasher = createSha256(), counter = { size: 0 };
            try { await writeChunks(to, f.path, tee(readChunks(from, f.path, { chunkSize }), hasher, counter), { ifVersion: null }); } catch (err) {
                return stop(f.path, err instanceof ConflictError ? 'a file appeared there meanwhile' : (err?.message || 'not written'));
            }
            source = { size: counter.size, sha256: hasher.digest() };
            const back = await hashStored(to, f.path, { chunkSize });
            if (back.size !== source.size || back.sha256 !== source.sha256) return stop(f.path, 'the copy did not match');
            copied++;
            versions.set(f.path, { from: f.version, to: (await to.stat(f.path))?.version ?? null });
        }
        bytes += source.size; done++;
        onProgress({ done, total: files.length, bytes, totalBytes, path: f.path });
    }
    return { ok: true, copied, already, total: files.length, bytes, versions };
}

/** Removes every file of a store (the old place, after a complete copy). Returns how many were removed. */
export async function clearStore(store) {
    let n = 0;
    for (const e of await store.list('')) { if (await store.delete(e.path)) n++; }
    return n;
}
