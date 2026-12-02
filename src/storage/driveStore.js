// storage/driveStore.js
// The storage contract (contract.js) on Google Drive, under one folder ("MajesticTab Library") in My Drive.
// Drive addresses files by id and lets two files share a name, so this adapter keeps the path model honest:
//  - a path is resolved by listing one folder level at a time (folder ids are remembered for the session);
//  - versions are the file's content checksum, `md5:<md5Checksum>` (decided 2026-11-29). Drive's own `version` counter is not used: Drive raises it
//    for a while after a file is made, with the same bytes (the conversion's 821 cloud copies went from 1 to 5-8), so a sync took them for changed.
//    A file Drive gives no checksum keeps the counter. Entries carry the counter as `legacyVersion`, and a condition (ifVersion) still accepts it,
//    so a sync record written before this change is honoured while the counter has not moved (treeSync.js rewrites it to the checksum);
//  - Drive has no conditional writes, so ifVersion is checked just before the write (`conditionalWrite: false`);
//  - two devices that create the same folder or file at once leave duplicates. The oldest wins, ours is removed, and a
//    create-only write that lost the race reports a ConflictError;
//  - with the drive.file scope the app sees only what it created, which is exactly this folder.
// `fetch` is the authenticated Drive call (googleDrive.driveFetch); `apiError` turns a failed Response into an Error.
import {
    CAPABILITIES, NotFoundError, ConflictError, StorageError, checkStorePath, checkStorePrefix,
} from './contract.js';
import { STORE_ROOT_NAME } from './storeInfo.js';

const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,size,version,md5Checksum,modifiedTime,createdTime';
const fold = (name) => name.normalize('NFC').toLowerCase();
const quote = (text) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
/** A file's version: its content checksum, else Drive's counter. */
export const driveVersionOf = (f) => (f?.md5Checksum ? `md5:${f.md5Checksum}` : String(f?.version));
/** Does `ifVersion` name this file as it is now (its checksum, or the counter a record written before checksums holds)? */
const isVersion = (f, ifVersion) => driveVersionOf(f) === ifVersion || String(f.version) === ifVersion;
const oldestFirst = (a, b) => (a.createdTime < b.createdTime ? -1 : a.createdTime > b.createdTime ? 1 : a.id < b.id ? -1 : 1);

async function defaultApiError(res) {
    let text = '';
    try { text = await res.text(); } catch (_) {}
    const err = new StorageError(`Google Drive returned an error (${res.status})${text ? `: ${text.slice(0, 200)}` : ''}`);
    err.status = res.status;
    return err;
}

async function pool(items, limit, fn) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) await fn(items[next++]);
    }));
}

/**
 * @param {{ fetch: (url: string, options?: object) => Promise<Response>, apiError?: (res: Response) => Promise<Error>, rootName?: string }} options
 */
export function createDriveStore({ fetch: rawCall, apiError = defaultApiError, rootName = STORE_ROOT_NAME, retryDelayMs = 800 } = {}) {
    if (typeof rawCall !== 'function') throw new TypeError('createDriveStore needs an authenticated fetch');
    // Google answers now and then with a bare 500/502/503/504 ("Unknown Error") that passes on its own: try again a few times with a growing pause.
    // A create that did land before the error is the duplicate case the write path already settles (the oldest file wins).
    const call = async (url, options) => {
        for (let attempt = 0; ; attempt++) {
            const res = await rawCall(url, options);
            if (![500, 502, 503, 504].includes(res.status) || attempt >= 3) return res;
            await new Promise((r) => setTimeout(r, retryDelayMs * 2 ** attempt));
        }
    };
    const caps = {
        [CAPABILITIES.rangeRead]: true, [CAPABILITIES.conditionalWrite]: false,
        [CAPABILITIES.cheapList]: false, [CAPABILITIES.realFolders]: true, [CAPABILITIES.copy]: true,
    };
    const fileIds = new Map();     // path -> Drive file id, filled by list() so a read skips the name lookup; dropped on a miss, write or delete
    const folderIds = new Map();   // '' (the store root) and 'packs/abc' -> Drive folder id
    let opened = false;

    async function json(res, action) {
        if (!res.ok) { const err = await apiError(res); err.action = action; throw err; }
        return res.json();
    }

    async function query(q, { pageSize = 1000 } = {}) {
        const out = [];
        let token = '';
        do {
            const url = `${API}?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(`nextPageToken,files(${FIELDS})`)}&pageSize=${pageSize}${token ? `&pageToken=${encodeURIComponent(token)}` : ''}&spaces=drive`;
            const body = await json(await call(url), 'Listing Google Drive');
            out.push(...(body.files || []));
            token = pageSize < 1000 ? '' : body.nextPageToken || '';
        } while (token);
        return out;
    }

    const childrenOf = (parentId) => query(`${quote(parentId)} in parents and trashed = false`);
    // Drive compares `name =` loosely, so keep only exact matches and report the near misses separately
    async function named(parentId, name) {
        const found = await query(`${quote(parentId)} in parents and name = ${quote(name)} and trashed = false`);
        return {
            exact: found.filter((f) => f.name === name),
            twin: found.find((f) => f.name !== name && fold(f.name) === fold(name)) || null,
        };
    }

    async function createFolder(parentId, name) {
        const res = await call(`${API}?fields=${encodeURIComponent(FIELDS)}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }),
        });
        return json(res, `Creating the folder ${name}`);
    }

    // The id of the folder for `dir` ('' is the store root, 'packs/abc' a subfolder), or null when absent and !create
    // Files are written a few at a time, so two writes into a new folder must share one lookup-or-create, not make the folder twice
    const dirPending = new Map();
    function dirId(dir, create) {
        if (folderIds.has(dir)) return Promise.resolve(folderIds.get(dir));
        const key = `${create ? 1 : 0}:${dir}`;
        if (!dirPending.has(key)) dirPending.set(key, resolveDir(dir, create).finally(() => dirPending.delete(key)));
        return dirPending.get(key);
    }
    async function resolveDir(dir, create) {
        if (folderIds.has(dir)) return folderIds.get(dir);
        let parentId;
        let name;
        if (dir === '') { parentId = 'root'; name = rootName; } else {
            const cut = dir.lastIndexOf('/');
            parentId = await dirId(cut < 0 ? '' : dir.slice(0, cut), create);
            if (!parentId) return null;
            name = dir.slice(cut + 1);
        }
        if (dir === '' && !rootName) { folderIds.set('', 'root'); return 'root'; }
        const { exact, twin } = await named(parentId, name);
        let folders = exact.filter((f) => f.mimeType === FOLDER).sort(oldestFirst);
        if (!folders.length) {
            if (twin && twin.mimeType === FOLDER) throw new ConflictError(`"${name}" collides with "${twin.name}": Drive ignores case here`);
            if (!create) return null;
            const made = await createFolder(parentId, name);
            // another device may have created it at the same moment: the oldest folder wins and an empty duplicate goes
            folders = (await named(parentId, name)).exact.filter((f) => f.mimeType === FOLDER).sort(oldestFirst);
            if (folders[0].id !== made.id) await call(`${API}/${made.id}`, { method: 'DELETE' }).catch(() => {});
        }
        folderIds.set(dir, folders[0].id);
        return folders[0].id;
    }

    const parentDir = (path) => path.split('/').slice(0, -1).join('/');
    const entryOf = (path, f) => ({ path, size: Number(f.size) || 0, version: driveVersionOf(f), ...(f.md5Checksum ? { legacyVersion: String(f.version) } : {}), modifiedTime: f.modifiedTime || '' });

    // The file at `path` as Drive reports it, with the folder it is in. `twin` is a differently-cased name in that folder.
    async function locate(path, { create = false } = {}) {
        const parentId = await dirId(parentDir(path), create);
        if (!parentId) return { parentId: null, file: null, twin: null };
        const name = path.slice(path.lastIndexOf('/') + 1);
        const { exact, twin } = await named(parentId, name);
        const files = exact.filter((f) => f.mimeType !== FOLDER).sort(oldestFirst);
        return { parentId, file: files[0] || null, twin: files.length ? null : twin, extras: files.slice(1) };
    }

    const multipart = (metadata, bytes) => {
        const boundary = `mt${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
        const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`;
        return { type: `multipart/related; boundary=${boundary}`, body: new Blob([head, bytes, `\r\n--${boundary}--`]) };
    };

    async function upload(parentId, name, bytes, existing) {
        if (existing) {
            const res = await call(`${UPLOAD}/${existing.id}?uploadType=media&fields=${encodeURIComponent(FIELDS)}`, {
                method: 'PATCH', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
            });
            return json(res, `Uploading ${name}`);
        }
        const { type, body } = multipart({ name, parents: [parentId] }, bytes);
        const res = await call(`${UPLOAD}?uploadType=multipart&fields=${encodeURIComponent(FIELDS)}`, { method: 'POST', headers: { 'Content-Type': type }, body });
        return json(res, `Uploading ${name}`);
    }

    async function pruneEmpty(dir) {
        while (dir) {
            const id = folderIds.get(dir);
            if (!id) return;
            try {
                if ((await query(`${quote(id)} in parents and trashed = false`, { pageSize: 1 })).length) return;
                await call(`${API}/${id}`, { method: 'DELETE' });
            } catch (_) { return; }
            folderIds.delete(dir);
            for (const k of [...folderIds.keys()]) if (k.startsWith(`${dir}/`)) folderIds.delete(k);
            dir = parentDir(dir);
        }
    }

    const staleOrMissing = (err) => err?.status === 404;
    // The version of a file just written or copied. Drive normally answers with the checksum at once; when it has not, its metadata is read once more,
    // so the version recorded now is the one a later listing reports
    async function settled(f) {
        if (f?.md5Checksum || !f?.id) return driveVersionOf(f);
        try { return driveVersionOf(await json(await call(`${API}/${f.id}?fields=${encodeURIComponent(FIELDS)}`), 'Checking the file')); } catch { return driveVersionOf(f); }
    }

    const store = {
        label: 'your Google Drive',
        location: `Google Drive / ${rootName || 'My Drive'}`,
        get capabilities() { return caps; },

        async open({ create } = {}) {
            if (opened) return true;
            opened = Boolean(await dirId('', Boolean(create)));
            return opened;
        },

        async list(prefix = '') {
            checkStorePrefix(prefix);
            const out = [];
            const seen = new Set();
            const walk = async (dir, id) => {
                const subdirs = [];
                for (const f of await childrenOf(id)) {
                    const p = dir ? `${dir}/${f.name}` : f.name;
                    if (f.mimeType === FOLDER) subdirs.push([p, f.id]);
                    else if (!f.mimeType.startsWith('application/vnd.google-apps.')) {
                        out.push(entryOf(p, f));
                        // two files with one name: locate() picks the oldest, so leave those to it
                        if (seen.has(p)) fileIds.delete(p); else { seen.add(p); fileIds.set(p, f.id); }
                    }
                }
                await pool(subdirs, 4, ([p, i]) => walk(p, i));
            };
            const start = prefix.replace(/\/$/, '');
            const id = await dirId(start, false);
            if (id) await walk(start, id);
            return out;
        },

        async stat(path) {
            checkStorePath(path);
            const { file } = await locate(path);
            return file ? entryOf(path, file) : null;
        },

        // The Drive store streams the body, so `onBytes(n)` reports bytes as they arrive (n is the count so far for this read)
        streamsProgress: true,

        async read(path, { range, onBytes } = {}) {
            checkStorePath(path);
            if (range && !(range.end > range.start)) {
                if (!(await this.stat(path))) throw new NotFoundError(`No such file: ${path}`);
                return new Uint8Array(0);
            }
            const fetchMedia = (id) => call(`${API}/${id}?alt=media`, range ? { headers: { Range: `bytes=${range.start}-${range.end - 1}` } } : {});
            let res = null;
            const cached = fileIds.get(path);
            if (cached) {
                res = await fetchMedia(cached);
                if (res.status === 404) { fileIds.delete(path); res = null; }
            }
            if (!res) {
                const { file } = await locate(path);
                if (!file) throw new NotFoundError(`No such file: ${path}`);
                fileIds.set(path, file.id);
                res = await fetchMedia(file.id);
            }
            if (res.status === 404) throw new NotFoundError(`No such file: ${path}`);
            if (res.status === 416) return new Uint8Array(0);
            if (!res.ok) throw await apiError(res);
            let bytes;
            if (onBytes && res.body && typeof res.body.getReader === 'function') {
                const reader = res.body.getReader();
                const parts = [];
                let got = 0;
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    parts.push(value);
                    got += value.length;
                    onBytes(got);
                }
                bytes = new Uint8Array(got);
                let at = 0;
                for (const part of parts) { bytes.set(part, at); at += part.length; }
            } else {
                bytes = new Uint8Array(await res.arrayBuffer());
                if (onBytes) onBytes(bytes.length);
            }
            if (range && res.status === 200) return bytes.slice(range.start, range.end);
            return bytes;
        },

        async write(path, bytes, { ifVersion } = {}) {
            checkStorePath(path);
            fileIds.delete(path);
            for (let attempt = 0; ; attempt++) {
                const { parentId, file, twin, extras } = await locate(path, { create: true });
                if (twin) throw new ConflictError(`"${twin.name}" already exists and differs from "${path.split('/').pop()}" only in case`);
                if (ifVersion !== undefined && (ifVersion === null ? file : (!file || !isVersion(file, ifVersion)))) {
                    throw new ConflictError(`${path} changed since it was read`, file ? driveVersionOf(file) : null);
                }
                const name = path.slice(path.lastIndexOf('/') + 1);
                let saved;
                try { saved = await upload(parentId, name, bytes, file); } catch (err) {
                    // the folder (or file) was removed by another device after we resolved it: resolve again once
                    if (staleOrMissing(err) && attempt === 0) { folderIds.clear(); fileIds.clear(); continue; }
                    throw err;
                }
                for (const extra of extras || []) await call(`${API}/${extra.id}`, { method: 'DELETE' }).catch(() => {});
                if (!file) {
                    // two devices creating the same file at once leave two files: keep the oldest
                    const rivals = (await named(parentId, name)).exact.filter((f) => f.mimeType !== FOLDER).sort(oldestFirst);
                    if (rivals.length > 1 && rivals[0].id !== saved.id) {
                        if (ifVersion === null) {
                            await call(`${API}/${saved.id}`, { method: 'DELETE' }).catch(() => {});
                            throw new ConflictError(`${path} was created by another device`, driveVersionOf(rivals[0]));
                        }
                        const winner = await upload(parentId, name, bytes, rivals[0]);
                        await call(`${API}/${saved.id}`, { method: 'DELETE' }).catch(() => {});
                        return { version: await settled(winner) };
                    }
                }
                return { version: await settled(saved) };
            }
        },

        // files.copy inside the same Drive: a new file at `to` (create only: a file already there is left to an upload, which replaces it in
        // place). Drive reports md5Checksum for the source and the copy; they match for a faithful copy.
        async copy(from, to, { ifVersion } = {}) {
            checkStorePath(from); checkStorePath(to);
            const { file: src } = await locate(from);
            if (!src) throw new NotFoundError(`No such file: ${from}`);
            const { parentId, file, twin } = await locate(to, { create: true });
            if (twin) throw new ConflictError(`"${twin.name}" already exists and differs from "${to.split('/').pop()}" only in case`);
            if (file) throw new ConflictError(`${to} already exists`, driveVersionOf(file));
            if (ifVersion !== undefined && ifVersion !== null) throw new ConflictError(`${to} changed since it was read`, null);
            const name = to.slice(to.lastIndexOf('/') + 1);
            const srcInfo = await json(await call(`${API}/${src.id}?fields=${encodeURIComponent('id,size,md5Checksum')}`), `Checking ${from.split('/').pop()}`);
            const made = await json(await call(`${API}/${src.id}/copy?fields=${encodeURIComponent(`${FIELDS},md5Checksum`)}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parents: [parentId] }),
            }), `Copying ${from.split('/').pop()}`);
            // two devices creating the same file at once leave two files: the oldest stays, this copy goes
            const rivals = (await named(parentId, name)).exact.filter((f) => f.mimeType !== FOLDER).sort(oldestFirst);
            if (rivals.length > 1 && rivals[0].id !== made.id) {
                await call(`${API}/${made.id}`, { method: 'DELETE' }).catch(() => {});
                throw new ConflictError(`${to} was created by another device`, driveVersionOf(rivals[0]));
            }
            fileIds.set(to, made.id);
            return { version: await settled(made), size: Number(made.size) || 0, contentHash: made.md5Checksum || null, sourceHash: srcInfo.md5Checksum || null };
        },

        async delete(path, { ifVersion } = {}) {
            checkStorePath(path);
            fileIds.delete(path);
            const { file, extras } = await locate(path);
            if (ifVersion !== undefined && (ifVersion === null ? file : (!file || !isVersion(file, ifVersion)))) {
                throw new ConflictError(`${path} changed since it was read`, file ? driveVersionOf(file) : null);
            }
            if (!file) return false;
            for (const f of [file, ...(extras || [])]) {
                const res = await call(`${API}/${f.id}`, { method: 'DELETE' });
                if (!res.ok && res.status !== 404) throw await apiError(res);
            }
            await pruneEmpty(parentDir(path));
            return true;
        },
    };
    // A Google error that names no file leaves a sync with nothing to act on: say which file the failed request was for
    for (const op of ['read', 'write', 'copy', 'delete', 'stat']) {
        const run = store[op];
        store[op] = async function (path, ...rest) {
            try { return await run.call(this, path, ...rest); } catch (err) {
                if (err && err.status && !err.path) {
                    err.path = path;
                    err.message = `${err.message} [${op} ${path}]`;
                }
                throw err;
            }
        };
    }
    return store;
}
