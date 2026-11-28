// storage/storeCopy.js
// Copies a whole library from one store to another (contract.js), for moving the folder library to a new place (decided 2026-11-28: copy every file,
// check each one, and only then clear the old place). Create-only: a file the target already has with the same size and sha256 is taken as copied
// (so a stopped copy resumes), a different file at the same path stops the copy and nothing is cleared. Nothing in the source is removed here;
// `clearStore` is a separate step the caller runs only after a complete, checked copy.
import { ConflictError } from './contract.js';
import { sha256 } from '../mpak/core/index.js';

const toBytes = (b) => (b instanceof Uint8Array ? b : new Uint8Array(b));

/**
 * @param from, to   stores (open)
 * @param o.onProgress  ({ done, total, bytes, totalBytes, path })
 * @param o.shouldStop  () => boolean, checked between files
 * @returns { ok, copied, already, total, bytes, stopped?, problem?: { path, reason } }
 */
export async function copyStore(from, to, { onProgress = () => {}, shouldStop = () => false } = {}) {
    const files = (await from.list('')).sort((a, b) => (a.path < b.path ? -1 : 1));
    const there = new Map((await to.list('')).map((e) => [e.path, e]));
    const totalBytes = files.reduce((n, f) => n + (f.size || 0), 0);
    let copied = 0, already = 0, bytes = 0, done = 0;
    for (const f of files) {
        if (shouldStop()) return { ok: false, stopped: true, copied, already, total: files.length, bytes };
        const data = toBytes(await from.read(f.path));
        const hash = await sha256(data);
        const have = there.get(f.path);
        if (have) {
            const same = have.size === data.byteLength && (await sha256(toBytes(await to.read(f.path)))) === hash;
            if (!same) return { ok: false, problem: { path: f.path, reason: 'a different file is already there' }, copied, already, total: files.length, bytes };
            already++;
        } else {
            try { await to.write(f.path, data, { ifVersion: null }); } catch (err) {
                return { ok: false, problem: { path: f.path, reason: err instanceof ConflictError ? 'a file appeared there meanwhile' : (err?.message || 'not written') }, copied, already, total: files.length, bytes };
            }
            const back = toBytes(await to.read(f.path));
            if (back.byteLength !== data.byteLength || (await sha256(back)) !== hash) {
                return { ok: false, problem: { path: f.path, reason: 'the copy did not match' }, copied, already, total: files.length, bytes };
            }
            copied++;
        }
        bytes += data.byteLength; done++;
        onProgress({ done, total: files.length, bytes, totalBytes, path: f.path });
    }
    return { ok: true, copied, already, total: files.length, bytes };
}

/** Removes every file of a store (the old place, after a complete copy). Returns how many were removed. */
export async function clearStore(store) {
    let n = 0;
    for (const e of await store.list('')) { if (await store.delete(e.path)) n++; }
    return n;
}
