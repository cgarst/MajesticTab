// storage/cloudOnlyView.js
// The folder library's own view of its store with online-only (onlineOnly.js): files kept in the cloud only show as present, so the library
// lists them, Manage files and Needs attention don't take them for missing, and opening one brings it down. Nothing is written to stand in for
// them: the device's folder holds only real files, and tree sync works on the raw store (its baseline is the record of what is in the cloud).
//   list / stat       the raw entries, plus each cloud-only file not here: { path, size, version: 'cloud-only:<cloud version>', cloudOnly: true }
//   read / readChunks a cloud-only file is fetched first (`fetch(path)`: brought down, written here, recorded); offline it rejects with
//                     CloudOnlyError and a plain message
//   write             over a cloud-only file: a new file here (the next sync sends it up as a change)
//   delete            of a cloud-only file: `removeCloudOnly(path)` records it as removed here, so the next sync removes it in the cloud too, as a
//                     removal of a file that is here would
//   move              of a cloud-only file: fetched first, then moved
// The change feed is off in the view: reconcile then lists in full, so files that became cloud-only show at once.
import { CAPABILITIES, NotFoundError } from './contract.js';
import { cloudOnlyVersion, isCloudOnlyVersion } from './treeSync.js';

/**
 * @param raw                 the store of this device's bytes
 * @param o.cloudFiles        async () => Map path -> { size } of the files kept in the cloud only (from the current location's baseline)
 * @param o.fetch             async (path) => bytes: brings a cloud-only file down (onlineOnly.fetchCloudOnly, with the baseline saved)
 * @param o.removeCloudOnly   async (path) => void: records a cloud-only file as removed here
 */
export function createCloudOnlyView(raw, { cloudFiles, fetch, removeCloudOnly }) {
    const missing = (err) => err instanceof NotFoundError || err?.name === 'NotFoundError';
    const cloudEntry = async (path) => { const c = (await cloudFiles()).get(path); return c ? { path, size: c.size || 0, version: cloudOnlyVersion(c.r), cloudOnly: true } : null; };
    const view = Object.create(raw);
    Object.assign(view, {
        capabilities: { ...(raw.capabilities || {}), [CAPABILITIES.changeFeed]: false },
        changesSince: undefined,
        raw,
        async list(prefix = '') {
            const here = await raw.list(prefix);
            const have = new Set(here.map((e) => e.path));
            const extra = [];
            for (const [path, c] of await cloudFiles()) if (path.startsWith(prefix) && !have.has(path)) extra.push({ path, size: c.size || 0, version: cloudOnlyVersion(c.r), cloudOnly: true });
            return [...here, ...extra];
        },
        async stat(path) { return (await raw.stat(path)) || cloudEntry(path); },
        async read(path, opts) {
            try { return await raw.read(path, opts); } catch (err) {
                if (!missing(err) || !(await cloudEntry(path))) throw err;
                const bytes = await fetch(path);
                return opts?.range ? bytes.subarray(opts.range.start, opts.range.end) : bytes;
            }
        },
        async write(path, bytes, opts = {}) {
            return raw.write(path, bytes, isCloudOnlyVersion(opts.ifVersion) ? { ...opts, ifVersion: null } : opts);
        },
        async delete(path, opts) {
            if (!(await raw.stat(path)) && (await cloudEntry(path))) { await removeCloudOnly(path); return true; }
            return raw.delete(path, opts && isCloudOnlyVersion(opts.ifVersion) ? { ...opts, ifVersion: undefined } : opts);
        },
    });
    if (typeof raw.move === 'function') {
        view.move = async (from, to, opts = {}) => {
            if (!(await raw.stat(from)) && (await cloudEntry(from))) { await fetch(from); return raw.move(from, to, { ...opts, ifVersion: undefined }); }
            return raw.move(from, to, opts);
        };
    }
    if (typeof raw.readChunks === 'function') {
        view.readChunks = async function* (path, opts) {
            if (!(await raw.stat(path)) && (await cloudEntry(path))) await fetch(path);
            yield* raw.readChunks(path, opts);
        };
    }
    return view;
}
