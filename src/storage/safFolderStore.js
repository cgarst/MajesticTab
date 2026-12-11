// storage/safFolderStore.js
// The storage contract (contract.js) on a folder the person chose with Android's folder picker (Storage Access Framework), so a sync tool
// (Syncthing, FolderSync, a cloud app's folder and the like) can keep it in step. There is no path to such a folder, only content URIs, so the
// files are reached through tauri-plugin-android-fs (its JS API is passed in as `afs`; src/phoneLibraryFolder.js loads it).
//
// The same contract and the same version as folderStore.js's native store: a file's version is "<mtime ms>:<size>" (the provider's last-modified
// column is milliseconds since the epoch, 0 when the provider does not report one; there is no inode). Files stay real files the person can see.
//
// What the provider layer forces, and what this does about it (read from the plugin's source, 31.0.1):
//  - A path has no URI of its own. A directory read is one query and returns the URI, size and time of every child, so each directory is read
//    once and kept (`dirs`), a few seconds at most. A write changes the kept entry in place; anything that fails to find a file reads the
//    directory again before it says the file is missing. list() always reads fresh: it is the rescan.
//  - Creating a file whose name exists gives it a new number ("name (1).ext") instead of failing, and renaming onto an existing name is up to the
//    provider (the local one refuses, a cloud one may number it). So a name is always checked against a fresh listing first, a created or renamed
//    file's real name is read back, and a wrong name is removed and reported, never kept.
//  - Replacing a file. Writing to an existing file's URI truncates it (the plugin tries "wt", then "rwt", then "w" with a truncate, so a smaller
//    write leaves no stale tail). That is one modification to a sync tool, but a write that dies half way has lost the old bytes. A temporary
//    file, a delete and a rename never lose the old bytes, but a sync tool sees the file deleted and a new one appear, and the rename is up to
//    the provider. Chosen by size: a file up to IN_PLACE_MAX (records, scores, text: written in a few milliseconds) is rewritten in place, so a
//    sync tool sees one change and no delete can reach another device; a larger file (audio, packs: seconds to write, rarely rewritten) goes to
//    "<name>.part", is checked by size, replaces the target (delete, then rename) and keeps the finished ".part" if the rename fails.
//  - There is no seek in a read stream, so a range read of a file up to WHOLE_CACHE_MAX reads it once and slices it (the last file is kept for
//    a few seconds, as a pack summary asks for several ranges), and a range of a larger file streams from the start and stops at its end.
import { CAPABILITIES, NotFoundError, ConflictError, StorageError, checkStorePath, checkStorePrefix, toBytes } from './contract.js';

export const IN_PLACE_MAX = 8 << 20;
const WHOLE_CACHE_MAX = 64 << 20;
const WHOLE_CACHE_MS = 10000;
const DIR_TTL_MS = 5000;
const WRITE_PIECE = 4 << 20;
const PART_SUFFIX = '.part';
const OCTET = 'application/octet-stream';   // a named type could make a provider add or change the extension

const fold = (name) => name.normalize('NFC').toLowerCase();
const splitPath = (path) => { const i = path.lastIndexOf('/'); return i < 0 ? ['', path] : [path.slice(0, i), path.slice(i + 1)]; };
const msOf = (t) => (t instanceof Date ? t.getTime() : Number(t || 0));
const versionOf = (mtime, size) => `${Math.round(mtime)}:${size}`;
const isoOf = (mtime) => new Date(mtime || 0).toISOString();
const isLitter = (name) => name === '.DS_Store' || name.startsWith('._') || /^(thumbs\.db|desktop\.ini)$/i.test(name);

/** The person's grant to the folder is gone (revoked in the system settings, the folder deleted or its provider removed). */
export class FolderAccessLostError extends StorageError {}

const MISSING = /not found|no such|does not exist|doesn't exist|FileNotFound|unknown uri|failed to find|not exist/i;
const DENIED = /permission|SecurityException|not granted|denied|no longer|revoked|not have (read|write)/i;
const errText = (err) => String(err?.message || err || '');
const isMissing = (err) => MISSING.test(errText(err));
const classify = (err) => (DENIED.test(errText(err)) && !MISSING.test(errText(err)) ? new FolderAccessLostError(`The library folder cannot be reached any more: ${errText(err)}`, { cause: err }) : err);

async function checkVersion(store, path, ifVersion, what) {
    if (ifVersion === undefined) return;
    const current = await store.stat(path);
    const currentVersion = current ? current.version : null;
    if (currentVersion !== ifVersion) throw new ConflictError(`Version mismatch ${what} ${path}`, currentVersion);
}

/**
 * @param rootUri the tree's root as the plugin gives it (an FsUri object)
 * @param {{ afs: object, label?: string, rootLabel?: string, now?: () => number }} options
 *   `afs`: readDir, getMetadata, readFile, openReadFileStream, openWriteFileStream, writeFile, createNewFile, createDir, removeFile,
 *   removeEmptyDir, renameFile, copyFile (tauri-plugin-android-fs-api).
 */
export function createSafFolderStore(rootUri, { afs, readRange = null, label = 'your library folder', rootLabel = 'the chosen folder', now = () => Date.now() } = {}) {
    const dirs = new Map();    // directory path ('' = root) -> { uri, at, entries: Map(name -> { name, isDir, uri, size, mtime }) }
    let whole = null;          // { path, version, bytes, at }: the last file read whole for range reads

    const entryOf = (r) => ({ name: r.name, isDir: r.type === 'Dir', uri: r.uri, size: r.type === 'Dir' ? 0 : Number(r.byteLength || 0), mtime: msOf(r.lastModified) });
    const fileInfo = (path, e) => ({ path, size: e.size, version: versionOf(e.mtime, e.size), modifiedTime: isoOf(e.mtime) });

    async function readDirEntries(uri) {
        let rows;
        try { rows = await afs.readDir(uri); } catch (err) { if (isMissing(err)) return null; throw classify(err); }
        const entries = new Map();
        for (const r of rows) entries.set(r.name, entryOf(r));
        return entries;
    }

    // The URI of the directory at `path`, from its parent's entries (the parent read again once when the name is not there); null when absent
    async function dirUri(path) {
        if (path === '') return rootUri;
        const [parent, name] = splitPath(path);
        for (let attempt = 0; attempt < 2; attempt++) {
            const p = await getDir(parent, { fresh: attempt > 0 });
            if (!p) return null;
            const e = p.entries.get(name);
            if (e?.isDir) return e.uri;
        }
        return null;
    }

    async function getDir(path, { fresh = false } = {}) {
        const hit = dirs.get(path);
        if (hit && !fresh && now() - hit.at < DIR_TTL_MS) return hit;
        const uri = await dirUri(path);
        if (!uri) { dirs.delete(path); return null; }
        const entries = await readDirEntries(uri);
        if (!entries) { dirs.delete(path); return null; }
        const rec = { uri, at: now(), entries };
        dirs.set(path, rec);
        return rec;
    }

    // Kept reads of `path` and everything under it are dropped: they are read again when next needed
    const forget = (path) => { dirs.delete(path); for (const k of [...dirs.keys()]) if (k.startsWith(`${path}/`)) dirs.delete(k); };
    // The folder itself is gone: also its name in the parent's kept read
    const dropDir = (path) => { forget(path); const [parent, name] = splitPath(path); dirs.get(parent)?.entries.delete(name); };

    // A file's entry. A miss reads the directory again once (a sync tool may have added it since).
    async function lookup(path) {
        const [dir, name] = splitPath(path);
        const hit = dirs.get(dir);
        const wasKept = Boolean(hit && now() - hit.at < DIR_TTL_MS);
        let rec = await getDir(dir);
        let e = rec?.entries.get(name);
        if (!e && wasKept) { rec = await getDir(dir, { fresh: true }); e = rec?.entries.get(name); }
        return e && !e.isDir ? { entry: e, dir: rec } : null;
    }

    // A folder or file name that differs from a sibling only in case or Unicode form would be the same name on a case-insensitive provider
    function assertNoTwin(rec, name, shown) {
        const wanted = fold(name);
        for (const e of rec.entries.values()) {
            if (e.name !== name && fold(e.name) === wanted) throw new ConflictError(`"${name}" collides with "${e.name}" in ${shown || '/'}: this folder ignores case`);
        }
    }

    // Every folder level of `dir`, made when missing (one level at a time, so the name is checked and read back)
    async function ensureDir(dir) {
        if (dir === '') return getDir('');
        if (!(await getDir(''))) throw new StorageError('The library folder is not available');
        let rec = null;
        let walked = '';
        for (const segment of dir.split('/')) {
            walked = walked ? `${walked}/${segment}` : segment;
            rec = await getDir(walked);
            if (!rec) {
                const parent = await getDir(splitPath(walked)[0], { fresh: true });
                const there = parent.entries.get(segment);
                if (there && !there.isDir) throw new ConflictError(`${walked} is a file`);
                if (!there) {
                    assertNoTwin(parent, segment, walked);
                    const made = await afs.createDir(parent.uri, segment);
                    const md = await afs.getMetadata(made);
                    if (md.name !== segment) {
                        try { await afs.removeEmptyDir(made); } catch (_) { /* left for the person: it is empty */ }
                        throw new ConflictError(`"${segment}" could not be made as named (the provider made "${md.name}")`);
                    }
                }
                rec = await getDir(walked, { fresh: true });
                if (!rec) throw new StorageError(`${walked} could not be made`);
            }
        }
        return rec;
    }

    // Makes the file `name` in `rec` (it must not exist: checked here) and returns { uri, md }; a provider that numbers a taken name is caught
    async function createFile(rec, dir, name) {
        const fresh = await getDir(dir, { fresh: true });
        if (!fresh) { dropDir(dir); throw new StorageError(`The folder ${dir || '/'} disappeared while ${name} was being written. Try again.`); }
        if (fresh.entries.has(name)) throw new ConflictError(`${name} appeared while it was being written`);
        assertNoTwin(fresh, name, dir);
        const uri = await afs.createNewFile(fresh.uri, name, OCTET);
        const md = await afs.getMetadata(uri);
        if (md.name !== name) {
            try { await afs.removeFile(uri); } catch (_) { /* an empty stray: the person can remove it */ }
            throw new ConflictError(`${name} could not be made as named (the provider made "${md.name}")`);
        }
        return { uri, md };
    }

    async function putBytes(uri, bytes) {
        if (bytes.length <= WRITE_PIECE) { await afs.writeFile(uri, bytes, { create: false }); return; }
        const w = (await afs.openWriteFileStream(uri, { create: false })).getWriter();
        try {
            for (let at = 0; at < bytes.length; at += WRITE_PIECE) await w.write(bytes.subarray(at, Math.min(bytes.length, at + WRITE_PIECE)));
            await w.close();
        } catch (err) { try { await w.abort(); } catch (_) { /* closed already */ } throw err; }
    }

    // Takes a finished "<name>.part" over `name`: delete the old file, rename. The finished file stays when the rename fails.
    async function promote(rec, dir, name, partUri, existing, size) {
        const md = await afs.getMetadata(partUri);
        if ((md.byteLength || 0) !== size) {
            try { await afs.removeFile(partUri); } catch (_) { /* a stray .part */ }
            throw new StorageError(`${name} was not written completely (${md.byteLength || 0} of ${size} bytes); the file was left as it was`);
        }
        if (existing) await afs.removeFile(existing.uri);
        let renamed = null;
        let lastErr = null;
        for (let attempt = 0; attempt < 2 && !renamed; attempt++) {
            try { renamed = await afs.renameFile(partUri, name); } catch (err) { lastErr = err; }
        }
        if (!renamed) throw new StorageError(`${name} was written as ${name}${PART_SUFFIX} but could not be renamed (${errText(lastErr)}). The finished copy is still in the folder.`);
        const after = await afs.getMetadata(renamed);
        if (after.name !== name) throw new StorageError(`${name} was written as "${after.name}" because the provider renamed it. The finished copy is in the folder under that name.`);
        return after;
    }

    async function writeVia(path, source, size, { ifVersion }) {
        const [dir, name] = splitPath(path);
        const rec = await ensureDir(dir);
        const existing = (await getDir(dir, { fresh: true }))?.entries.get(name);
        if (existing?.isDir) throw new ConflictError(`${path} is a folder`);
        const partName = `${name}${PART_SUFFIX}`;
        const stale = rec.entries.get(partName);
        if (stale && !stale.isDir) { try { await afs.removeFile(stale.uri); rec.entries.delete(partName); } catch (_) { /* overwritten below */ } }
        const part = await createFile(rec, dir, partName);
        try {
            if (source.bytes) await putBytes(part.uri, source.bytes);
            else {
                const w = (await afs.openWriteFileStream(part.uri, { create: false })).getWriter();
                try { for await (const c of source.chunks) await w.write(c); await w.close(); } catch (err) { try { await w.abort(); } catch (_) { /* closed */ } throw err; }
            }
        } catch (err) { try { await afs.removeFile(part.uri); } catch (_) { /* a stray .part */ } throw err; }
        const total = source.bytes ? source.bytes.length : (await afs.getMetadata(part.uri)).byteLength || 0;
        const done = await promote(rec, dir, name, part.uri, existing, total);
        forget(dir);
        return { path, size: done.byteLength || 0, version: versionOf(msOf(done.lastModified), done.byteLength || 0) };
    }

    const store = {
        label, location: rootLabel,
        capabilities: { [CAPABILITIES.rangeRead]: true, [CAPABILITIES.conditionalWrite]: false, [CAPABILITIES.cheapList]: true, [CAPABILITIES.realFolders]: true, [CAPABILITIES.move]: true, [CAPABILITIES.stream]: true, [CAPABILITIES.copy]: true },

        /** False when the folder is gone; throws FolderAccessLostError when the grant is. `create` has nothing to create: the person chose the folder. */
        async open() {
            const rec = await getDir('', { fresh: true });
            return Boolean(rec);
        },

        async list(prefix = '') {
            checkStorePrefix(prefix);
            const out = [];
            const walk = async (dir) => {
                const rec = await getDir(dir, { fresh: true });
                if (!rec) return;
                const subdirs = [];
                for (const e of rec.entries.values()) {
                    if (e.name.startsWith('.')) continue;     // hidden: the sync tools' own folders and files, a file manager's litter
                    const rel = dir ? `${dir}/${e.name}` : e.name;
                    if (e.isDir) subdirs.push(rel);
                    else if (!e.name.endsWith(PART_SUFFIX)) out.push(fileInfo(rel, e));
                }
                for (const d of subdirs) await walk(d);
            };
            await walk(prefix.replace(/\/$/, ''));
            return out;
        },

        async stat(path) {
            checkStorePath(path);
            const found = await lookup(path);
            if (!found) return null;
            // The listing may be a few seconds old: the file's own metadata is what an ifVersion check compares
            try {
                const md = await afs.getMetadata(found.entry.uri);
                if (md.type === 'Dir') return null;
                const entry = { ...found.entry, size: md.byteLength || 0, mtime: msOf(md.lastModified) };
                found.dir.entries.set(entry.name, entry);
                return fileInfo(path, entry);
            } catch (err) {
                if (!isMissing(err)) throw classify(err);
                forget(splitPath(path)[0]);
                const again = await lookup(path);
                return again ? fileInfo(path, again.entry) : null;
            }
        },

        async read(path, { range } = {}) {
            checkStorePath(path);
            const found = await lookup(path);
            if (!found) throw new NotFoundError(`No such file: ${path}`);
            const start = Math.max(0, range?.start ?? 0);
            if (range && range.end != null && range.end <= start) return new Uint8Array(0);
            const sliceOf = (bytes) => (range ? bytes.slice(start, Math.min(bytes.length, range.end ?? bytes.length)) : bytes);
            if (range && whole && whole.path === path && whole.version === fileInfo(path, found.entry).version && now() - whole.at < WHOLE_CACHE_MS) return sliceOf(whole.bytes);
            if (range && typeof readRange === 'function') {
                const len = Math.max(0, Math.min(found.entry.size, range.end ?? found.entry.size) - start);
                if (len === 0) return new Uint8Array(0);
                try { return new Uint8Array(await readRange(found.entry.uri, start, len)); } catch (err) {
                    if (isMissing(err)) { forget(splitPath(path)[0]); throw new NotFoundError(`No such file: ${path}`); }
                    throw classify(err);
                }
            }
            // A range of a large file streams from the start (a read stream cannot seek) and stops at the end of the range
            if (range && found.entry.size > WHOLE_CACHE_MAX) {
                const parts = [];
                for await (const c of store.readChunks(path, { range, chunkSize: 1 << 20 })) parts.push(c);
                const out = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
                let at = 0;
                for (const c of parts) { out.set(c, at); at += c.length; }
                return out;
            }
            let bytes;
            try { bytes = new Uint8Array(await afs.readFile(found.entry.uri)); } catch (err) {
                if (isMissing(err)) { forget(splitPath(path)[0]); throw new NotFoundError(`No such file: ${path}`); }
                throw classify(err);
            }
            if (range) whole = { path, version: fileInfo(path, found.entry).version, bytes, at: now() };
            return sliceOf(bytes);
        },

        // Pieces of a file (or a range of it), never more than a piece in memory. A read stream has no seek, so the bytes before the range are read and dropped.
        async *readChunks(path, { range, chunkSize = 1 << 20 } = {}) {
            checkStorePath(path);
            const found = await lookup(path);
            if (!found) throw new NotFoundError(`No such file: ${path}`);
            const start = Math.max(0, range?.start ?? 0);
            const end = Math.min(found.entry.size, range?.end ?? found.entry.size);
            if (start >= end) return;
            let stream;
            try { stream = await afs.openReadFileStream(found.entry.uri); } catch (err) {
                if (isMissing(err)) { forget(splitPath(path)[0]); throw new NotFoundError(`No such file: ${path}`); }
                throw classify(err);
            }
            const reader = stream.getReader();
            let at = 0;
            try {
                while (at < end) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    let piece = value;
                    const pieceStart = at;
                    at += piece.length;
                    if (at <= start) continue;
                    if (pieceStart < start) piece = piece.subarray(start - pieceStart);
                    if (at > end) piece = piece.subarray(0, piece.length - (at - end));
                    for (let o = 0; o < piece.length; o += chunkSize) yield piece.subarray(o, Math.min(piece.length, o + chunkSize));
                }
            } finally { try { await reader.cancel(); } catch (_) { /* finished */ } }
        },

        async write(path, bytes, { ifVersion } = {}) {
            checkStorePath(path);
            await checkVersion(store, path, ifVersion, 'writing');
            const data = await toBytes(bytes);
            const [dir, name] = splitPath(path);
            const rec = await ensureDir(dir);
            const existing = (await getDir(dir, { fresh: true }))?.entries.get(name);
            if (existing?.isDir) throw new ConflictError(`${path} is a folder`);
            whole = null;
            if (data.length > IN_PLACE_MAX) return { version: (await writeVia(path, { bytes: data }, data.length, { ifVersion })).version };
            let uri, md;
            if (existing) {
                uri = existing.uri;
                try { await putBytes(uri, data); } catch (err) {
                    // The file may have been cut to nothing by the failed write: the bytes are in memory, so once more before giving up
                    await putBytes(uri, data).catch(() => { throw err; });
                }
                md = await afs.getMetadata(uri);
            } else {
                const made = await createFile(rec, dir, name);
                uri = made.uri;
                try { await putBytes(uri, data); } catch (err) { try { await afs.removeFile(uri); } catch (_) { /* an empty stray */ } throw err; }
                md = await afs.getMetadata(uri);
            }
            const live = await getDir(dir);
            live?.entries.set(name, { name, isDir: false, uri, size: md.byteLength || 0, mtime: msOf(md.lastModified) });
            return { version: versionOf(msOf(md.lastModified), md.byteLength || 0) };
        },

        // The pieces go to "<name>.part", which replaces the file once complete (a size is not known before)
        async writeChunks(path, chunks, { ifVersion } = {}) {
            checkStorePath(path);
            await checkVersion(store, path, ifVersion, 'writing');
            whole = null;
            const done = await writeVia(path, { chunks }, 0, { ifVersion });
            return { version: done.version };
        },

        async delete(path, { ifVersion } = {}) {
            checkStorePath(path);
            await checkVersion(store, path, ifVersion, 'deleting');
            const found = await lookup(path);
            if (!found) return false;
            try { await afs.removeFile(found.entry.uri); } catch (err) { if (!isMissing(err)) throw classify(err); }
            if (whole?.path === path) whole = null;
            found.dir.entries.delete(found.entry.name);
            await pruneEmptyDirs(splitPath(path)[0]);
            return true;
        },

        // A copy inside the folder done by the provider: the bytes do not pass through the app. Create only.
        async copy(from, to, { ifVersion } = {}) {
            checkStorePath(from); checkStorePath(to);
            const src = await lookup(from);
            if (!src) throw new NotFoundError(`No such file: ${from}`);
            const there = await store.stat(to);
            if (there || (ifVersion !== undefined && ifVersion !== null)) throw new ConflictError(`${to} already exists`, there ? there.version : null);
            const [dir, name] = splitPath(to);
            const rec = await ensureDir(dir);
            const made = await createFile(rec, dir, name);
            try { await afs.copyFile(src.entry.uri, made.uri, { create: false }); } catch (err) { try { await afs.removeFile(made.uri); } catch (_) { /* an empty stray */ } throw err; }
            const md = await afs.getMetadata(made.uri);
            forget(dir);
            return { version: versionOf(msOf(md.lastModified), md.byteLength || 0), size: md.byteLength || 0, contentHash: null, sourceHash: null };
        },

        // Never replaces. In one folder it is a rename; across folders the provider copies the file and the original is removed once the copy has its size.
        async move(from, to, { ifVersion } = {}) {
            checkStorePath(from); checkStorePath(to);
            await checkVersion(store, from, ifVersion, 'moving');
            if (from === to) return { version: (await store.stat(from))?.version };
            const src = await lookup(from);
            if (!src) throw new NotFoundError(`No such file: ${from}`);
            if (await store.stat(to)) throw new ConflictError(`${to} already exists`);
            const [fromDir] = splitPath(from);
            const [toDir, toName] = splitPath(to);
            whole = null;
            if (fromDir === toDir) {
                const rec = await getDir(toDir, { fresh: true });
                assertNoTwin(rec, toName, toDir);
                const renamed = await afs.renameFile(src.entry.uri, toName);
                const md = await afs.getMetadata(renamed);
                forget(toDir);
                if (md.name !== toName) throw new StorageError(`${from} was renamed to "${md.name}" by the provider, not ${toName}`);
                return { version: versionOf(msOf(md.lastModified), md.byteLength || 0) };
            }
            const made = await store.copy(from, to);
            if (made.size !== src.entry.size) {
                await store.delete(to).catch(() => {});
                throw new StorageError(`The copy of ${from} could not be verified; the original was kept`);
            }
            await store.delete(from);
            return { version: made.version };
        },
    };

    // A folder left with nothing in it (or only what a file manager leaves) is removed, so the person's folder does not fill with shells
    async function pruneEmptyDirs(dir) {
        while (dir) {
            const rec = await getDir(dir, { fresh: true });
            if (!rec) { [dir] = splitPath(dir); continue; }
            if (![...rec.entries.values()].every((e) => !e.isDir && isLitter(e.name))) return;
            try { for (const e of rec.entries.values()) await afs.removeFile(e.uri); await afs.removeEmptyDir(rec.uri); } catch (_) { return; }
            dropDir(dir);
            [dir] = splitPath(dir);
        }
    }

    return store;
}
