// storage/indexedDbStore.js
// The storage contract (contract.js) on IndexedDB, for the browser app's own library (no folder granted, or Safari/iOS).
// NOT WIRED: nothing in the app creates this store yet; the live library still uses fileStore.js and its own database.
// It opens a database of its own (default name below), so it never touches `majestictab_db`.
//
// Two object stores keep metadata and bytes apart, so list() never loads a blob:
//   meta   key = path   { path, fold, size, version, modifiedTime }   `fold` (NFC, lower case) has an index, for case twins
//   blobs  key = path   { path, blob }                                a Blob; range reads use Blob.slice
// list(prefix) is one key-range query on `meta`. write, delete and move each run in ONE readwrite transaction over both
// stores, so the metadata and the bytes agree, ifVersion is checked and applied atomically (conditionalWrite is true), and
// an error rolls everything back. A transaction closes when it has no pending request, so nothing here awaits anything
// but IndexedDB requests between the first and last request of a transaction (bytes are made into a Blob before it opens).
//
// The factory is injected, so tests run it on a fake: createIndexedDbStore({ indexedDB, IDBKeyRange }). In a browser
// pass nothing and the globals are used.
import { CAPABILITIES, NotFoundError, ConflictError, StorageError, checkStorePath, checkStorePrefix } from './contract.js';

export const INDEXED_DB_STORE_NAME = 'majestictab_library_files';
const SCHEMA_VERSION = 1;
const META = 'meta';
const BLOBS = 'blobs';
const fold = (name) => name.normalize('NFC').toLowerCase();

const request = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

function asStorageError(err) {
    if (err && err.name === 'QuotaExceededError') return new StorageError('There is not enough storage space on this device for that file', { cause: err });
    return err;
}

let versionCounter = 0;
const newVersion = () => `${Date.now().toString(36)}-${(versionCounter++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/**
 * @param {{ name?: string, label?: string, indexedDB?: object, IDBKeyRange?: object }} options
 */
export function createIndexedDbStore({ name = INDEXED_DB_STORE_NAME, label = 'this browser', indexedDB: factory, IDBKeyRange: Range } = {}) {
    const idb = () => factory || globalThis.indexedDB;
    const keyRange = () => Range || globalThis.IDBKeyRange;
    let db = null;

    const metaOf = (m) => ({ path: m.path, size: m.size, version: m.version, modifiedTime: m.modifiedTime });

    /** One transaction over both stores; `fn(meta, blobs)` may await IndexedDB requests only. Any throw aborts it. */
    async function run(mode, fn) {
        if (!db) throw new StorageError('The store is not open');
        const tx = db.transaction([META, BLOBS], mode);
        const done = new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new StorageError('The transaction was aborted'));
        });
        done.catch(() => {});
        let result;
        try { result = await fn(tx.objectStore(META), tx.objectStore(BLOBS)); } catch (err) {
            try { tx.abort(); } catch (_) {}
            throw asStorageError(err);
        }
        try { await done; } catch (err) { throw asStorageError(err); }
        return result;
    }

    // A name that differs from an existing one only in case or unicode form is a conflict, like the folder stores
    async function assertNoTwin(metaStore, path, ignorePath) {
        const twins = await request(metaStore.index('fold').getAll(fold(path)));
        const other = twins.find((m) => m.path !== path && m.path !== ignorePath);
        if (other) throw new ConflictError(`"${path}" collides with "${other.path}": names here ignore case`, other.version);
    }

    const store = {
        label, location: name,
        capabilities: {
            [CAPABILITIES.rangeRead]: true, [CAPABILITIES.conditionalWrite]: true, [CAPABILITIES.cheapList]: true,
            [CAPABILITIES.realFolders]: false, [CAPABILITIES.move]: true,
        },

        /** With create:false a database that does not exist yet is not created: resolves false. */
        async open({ create } = {}) {
            if (db) return true;
            if (!idb()) throw new StorageError('IndexedDB is not available here');
            let fresh = false;
            const opened = await new Promise((resolve, reject) => {
                const req = idb().open(name, SCHEMA_VERSION);
                req.onupgradeneeded = (event) => {
                    fresh = true;
                    if (!create) { event.target.transaction.abort(); return; }
                    const d = req.result;
                    const meta = d.createObjectStore(META, { keyPath: 'path' });
                    meta.createIndex('fold', 'fold', { unique: false });
                    d.createObjectStore(BLOBS, { keyPath: 'path' });
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => (fresh && !create ? resolve(null) : reject(req.error));
                req.onblocked = () => reject(new StorageError('Another tab is holding an older version of the library open'));
            });
            if (!opened) return false;
            db = opened;
            db.onversionchange = () => { db.close(); db = null; };
            return true;
        },

        /** Metadata only: no blob is read. */
        async list(prefix = '') {
            checkStorePrefix(prefix);
            return run('readonly', async (meta) => {
                const range = prefix ? keyRange().bound(prefix, `${prefix}￿`) : undefined;
                return (await request(meta.getAll(range))).map(metaOf);
            });
        },

        async stat(path) {
            checkStorePath(path);
            return run('readonly', async (meta) => { const m = await request(meta.get(path)); return m ? metaOf(m) : null; });
        },

        async read(path, { range } = {}) {
            checkStorePath(path);
            const blob = await run('readonly', async (_meta, blobs) => (await request(blobs.get(path)))?.blob);
            if (!blob) throw new NotFoundError(`No such file: ${path}`);
            const part = range ? blob.slice(Math.max(0, range.start ?? 0), Math.min(blob.size, range.end ?? blob.size)) : blob;
            return new Uint8Array(await part.arrayBuffer());
        },

        async write(path, bytes, { ifVersion } = {}) {
            checkStorePath(path);
            const blob = typeof Blob !== 'undefined' && bytes instanceof Blob ? bytes : new Blob([bytes]);
            const entry = { path, fold: fold(path), size: blob.size, version: newVersion(), modifiedTime: new Date().toISOString() };
            return run('readwrite', async (meta, blobs) => {
                const current = await request(meta.get(path));
                if (ifVersion !== undefined && (current ? current.version : null) !== ifVersion) {
                    throw new ConflictError(`Version mismatch writing ${path}`, current ? current.version : null);
                }
                if (!current) await assertNoTwin(meta, path);
                meta.put(entry);
                blobs.put({ path, blob });
                return { version: entry.version };
            });
        },

        async delete(path, { ifVersion } = {}) {
            checkStorePath(path);
            return run('readwrite', async (meta, blobs) => {
                const current = await request(meta.get(path));
                if (ifVersion !== undefined && (current ? current.version : null) !== ifVersion) {
                    throw new ConflictError(`Version mismatch deleting ${path}`, current ? current.version : null);
                }
                if (!current) return false;
                meta.delete(path);
                blobs.delete(path);
                return true;
            });
        },

        /** A rename in one transaction: the version and the modified time stay, the blob is re-keyed, nothing is read into memory. */
        async move(from, to, { ifVersion } = {}) {
            checkStorePath(from);
            checkStorePath(to);
            return run('readwrite', async (meta, blobs) => {
                const source = await request(meta.get(from));
                if (!source) throw new NotFoundError(`No such file: ${from}`);
                if (ifVersion !== undefined && source.version !== ifVersion) throw new ConflictError(`Version mismatch moving ${from}`, source.version);
                if (from === to) return { version: source.version };
                const target = await request(meta.get(to));
                if (target) throw new ConflictError(`${to} already exists`, target.version);
                await assertNoTwin(meta, to, from);
                const held = await request(blobs.get(from));
                if (!held) throw new StorageError(`${from} has no stored bytes`);
                meta.put({ ...source, path: to, fold: fold(to) });
                blobs.put({ path: to, blob: held.blob });
                meta.delete(from);
                blobs.delete(from);
                return { version: source.version };
            });
        },

        close() { if (db) { db.close(); db = null; } },
    };
    return store;
}
