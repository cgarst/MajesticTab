// storage/folderStore.js
// The storage contract (contract.js) on a local folder, reached two ways like folderBackup.js:
//   - browsers: File System Access API directory handles (Chrome, Edge)
//   - desktop app and iCloud Drive: Tauri's fs plugin on a path
// Both keep the files as real files, so the user can see and copy them. Version of a file is "<mtimeMs>:<size>[:<inode>]". Every write replaces the file by rename, so where
// the platform reports an inode it tells apart two same-size writes within one clock tick; a browser handle has none, so
// there a same-size rewrite in the same millisecond is not told apart (callers that need that read the capability).
//
// Folder file systems are usually case-insensitive (macOS, Windows). Writing "case/file" next to "Case/File" would
// silently replace it, so a write whose name differs from an existing sibling only in case or unicode form throws
// ConflictError instead. A directory is checked once per store, then remembered.
import { CAPABILITIES, NotFoundError, ConflictError, StorageError, checkStorePath, checkStorePrefix, toBytes } from './contract.js';

const STAT_CONCURRENCY = 16;
const PART_SUFFIX = '.part';
const fold = (name) => name.normalize('NFC').toLowerCase();
const versionOf = (mtimeMs, size, ino) => `${Math.round(mtimeMs)}:${size}${ino ? `:${ino}` : ''}`;
const isoOf = (mtimeMs) => new Date(mtimeMs || 0).toISOString();
const splitPath = (path) => { const i = path.lastIndexOf('/'); return i < 0 ? ['', path] : [path.slice(0, i), path.slice(i + 1)]; };

async function pool(items, limit, worker) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) { const i = next++; out[i] = await worker(items[i], i); }
    }));
    return out;
}

/** Shared by both flavours: the check-then-write ifVersion rule, and the result shape. */
async function checkVersion(store, path, ifVersion, what) {
    if (ifVersion === undefined) return;
    const current = await store.stat(path);
    const currentVersion = current ? current.version : null;
    if (currentVersion !== ifVersion) throw new ConflictError(`Version mismatch ${what} ${path}`, currentVersion);
}

// --- browser: File System Access API ---

/**
 * @param rootHandle a FileSystemDirectoryHandle the user granted
 * @param {{ rootName?: string, label?: string }} options  rootName is the folder created inside it ('' uses the handle itself)
 */
export function createBrowserFolderStore(rootHandle, { rootName = 'MajesticTab Library', label = 'the folder' } = {}) {
    let root = null;
    const verified = new Set();

    const notFound = (err) => err?.name === 'NotFoundError' || err?.name === 'TypeMismatchError';

    /** The directory handle for `dir` ('' is the root); null when absent and !create. */
    async function dirHandle(dir, create) {
        let handle = root;
        let walked = '';
        for (const segment of dir ? dir.split('/') : []) {
            if (create && !verified.has(`${walked}/${segment}`)) await assertNoCaseTwin(handle, segment, `${walked}/${segment}`);
            try { handle = await handle.getDirectoryHandle(segment, { create }); } catch (err) {
                if (notFound(err)) return null;
                throw err;
            }
            walked = walked ? `${walked}/${segment}` : segment;
            if (create) verified.add(walked);
        }
        return handle;
    }

    async function assertNoCaseTwin(parent, name, shown) {
        const wanted = fold(name);
        for await (const [existing] of parent.entries()) {
            if (existing !== name && fold(existing) === wanted) {
                throw new ConflictError(`"${name}" collides with "${existing}" in ${shown}: this folder ignores case`);
            }
        }
    }

    async function fileHandle(path, create) {
        const [dir, name] = splitPath(path);
        const parent = await dirHandle(dir, create);
        if (!parent) return null;
        if (create) await assertNoCaseTwinOnce(parent, dir, name);
        try { return await parent.getFileHandle(name, { create }); } catch (err) {
            if (notFound(err)) return null;
            throw err;
        }
    }
    // Files in a directory are checked on every write (a twin may appear any time), but only when the exact name is absent
    async function assertNoCaseTwinOnce(parent, dir, name) {
        try { await parent.getFileHandle(name); return; } catch (err) { if (!notFound(err)) throw err; }
        await assertNoCaseTwin(parent, name, dir || '/');
    }

    async function walk(handle, base, out) {
        const files = [];
        for await (const [name, child] of handle.entries()) {
            if (child.kind === 'directory') files.push(...await walk(child, `${base}${name}/`, []));
            else if (!name.endsWith(PART_SUFFIX)) files.push({ base, name, child });
        }
        return out.concat(files);
    }

    const store = {
        label, location: rootName ? `${rootHandle.name} / ${rootName}` : rootHandle.name,
        capabilities: { [CAPABILITIES.rangeRead]: true, [CAPABILITIES.conditionalWrite]: false, [CAPABILITIES.cheapList]: true, [CAPABILITIES.realFolders]: true },

        async open({ create } = {}) {
            try {
                root = rootName ? await rootHandle.getDirectoryHandle(rootName, { create: Boolean(create) }) : rootHandle;
                return true;
            } catch (err) {
                if (notFound(err)) return false;
                throw err;
            }
        },

        async list(prefix = '') {
            checkStorePrefix(prefix);
            const start = await dirHandle(prefix.replace(/\/$/, ''), false);
            if (!start) return [];
            const found = await walk(start, prefix, []);
            return pool(found, STAT_CONCURRENCY, async ({ base, name, child }) => {
                const file = await child.getFile();
                return { path: `${base}${name}`, size: file.size, version: versionOf(file.lastModified, file.size), modifiedTime: isoOf(file.lastModified) };
            });
        },

        async stat(path) {
            checkStorePath(path);
            const handle = await fileHandle(path, false);
            if (!handle) return null;
            const file = await handle.getFile();
            return { path, size: file.size, version: versionOf(file.lastModified, file.size), modifiedTime: isoOf(file.lastModified) };
        },

        async read(path, { range } = {}) {
            checkStorePath(path);
            const handle = await fileHandle(path, false);
            if (!handle) throw new NotFoundError(`No such file: ${path}`);
            const file = await handle.getFile();
            const blob = range ? file.slice(Math.max(0, range.start ?? 0), Math.min(file.size, range.end ?? file.size)) : file;
            return new Uint8Array(await blob.arrayBuffer());
        },

        async write(path, bytes, { ifVersion } = {}) {
            checkStorePath(path);
            await checkVersion(store, path, ifVersion, 'writing');
            const handle = await fileHandle(path, true);
            // The content lands in a swap file and replaces the target on close, so no half-written file is ever visible
            const writable = await handle.createWritable();
            try { await writable.write(bytes); await writable.close(); } catch (err) { try { await writable.abort?.(); } catch (_) {} throw err; }
            const file = await handle.getFile();
            return { version: versionOf(file.lastModified, file.size) };
        },

        async delete(path, { ifVersion } = {}) {
            checkStorePath(path);
            await checkVersion(store, path, ifVersion, 'deleting');
            const [dir, name] = splitPath(path);
            const parent = await dirHandle(dir, false);
            if (!parent) return false;
            try { await parent.removeEntry(name); } catch (err) {
                if (notFound(err)) return false;
                throw err;
            }
            await pruneEmpty(dir);
            return true;
        },
    };

    // Empty folders are not part of the contract; clear them so the user's folder does not fill with shells
    async function pruneEmpty(dir) {
        while (dir) {
            const [parentDir, name] = splitPath(dir);
            const parent = await dirHandle(parentDir, false);
            const handle = parent && await dirHandle(dir, false);
            if (!handle) return;
            for await (const _ of handle.entries()) return;
            try { await parent.removeEntry(name); } catch (_) { return; }
            verified.delete(dir);
            dir = parentDir;
        }
    }
    return store;
}

// --- desktop app: Tauri fs plugin ---

/**
 * @param rootPath absolute path of the folder the user chose
 * @param {{ fs?: object, rootName?: string, label?: string, rootLabel?: string, icloud?: { download?: (absPath: string) => Promise<void>, listsEvicted?: boolean, timeoutMs?: number, pollMs?: number }, coordinate?: { replace?: Function, move?: Function, remove?: Function, fetch?: Function } }} options
 *   `fs` defaults to the Tauri plugin. `icloud` is for a folder inside iCloud Drive: a file that iCloud has moved out of
 *   the device is left as a hidden ".name.icloud" stub. It is listed under its real name with version "evicted" (and size 0),
 *   and reading it asks `download` to fetch it and waits for it to arrive. `listsEvicted`: the one-call listing (`listTree`) reports those
 *   stubs itself (`evicted: true` rows), so the folder need not be walked.
 *   `coordinate` is for a folder a cloud provider watches (a folder chosen in the iOS Files app): the app's file coordinator does the writes that
 *   change a file already there (`replace(partial, target)` puts the finished `.part` file over the target in one step, `move(from, to)`,
 *   `remove(path)`), and `fetch(path)` makes a file available on the device. A read that fails, or comes back empty for a file that has a size,
 *   is retried once after `fetch`. All paths are absolute.
 */
/** Files a file manager leaves in a folder by itself; never part of a library. */
const isFileManagerLitter = (name) => name === '.DS_Store' || name.startsWith('._') || /^(thumbs\.db|desktop\.ini)$/i.test(name);

// Android's WebView cannot post a binary body, so Tauri sends the bytes of a call as a JSON array of numbers: one write of a large file ran the
// app out of memory. There a file goes over in pieces of this size.
const ANDROID_WRITE_PIECE = 512 << 10;
const androidPiece = () => (/Android/i.test(globalThis.navigator?.userAgent || '') ? ANDROID_WRITE_PIECE : 0);

/** Writes all of `bytes` through an open handle, at most `piece` bytes a call (0: no limit). A call may take fewer bytes than it was given. */
async function writeAll(fh, bytes, piece) {
    for (let at = 0; at < bytes.length;) {
        const n = await fh.write(at || (piece && piece < bytes.length) ? bytes.subarray(at, piece ? at + piece : bytes.length) : bytes);
        if (!(n > 0)) throw new StorageError(`The file could not be written completely (${at} of ${bytes.length} bytes)`);
        at += n;
    }
}

export function createNativeFolderStore(rootPath, { fs, rootName = 'MajesticTab Library', label = 'the folder', rootLabel, icloud, listTree, coordinate, writePiece = androidPiece() } = {}) {
    const api = () => fs || window.__TAURI__.fs;
    const sep = rootPath.includes('\\') && !rootPath.includes('/') ? '\\' : '/';
    const base = rootPath.replace(/[\\/]+$/, '');
    const rootDir = rootName ? `${base}${sep}${rootName}` : base;
    const abs = (path) => (path ? `${rootDir}${sep}${path.split('/').join(sep)}` : rootDir);
    const verified = new Set();
    // os error 3 is Windows' answer when a folder above the path is missing too, as for the first file of a new song
    const isMissing = (err) => /not found|no such file|ENOENT|os error [23]\b|cannot find the (file|path)|does not exist/i.test(String(err?.message || err));

    async function names(dirPath) {
        try { return await api().readDir(dirPath); } catch (err) {
            if (isMissing(err)) return null;
            throw err;
        }
    }

    async function assertNoCaseTwin(dir, name) {
        const entries = await names(abs(dir));
        if (!entries) return;
        const wanted = fold(name);
        for (const e of entries) {
            if (e.name !== name && fold(e.name) === wanted) throw new ConflictError(`"${name}" collides with "${e.name}": this folder ignores case`);
        }
    }

    // Every folder level along `path` and its file name are checked against case twins once per store
    async function checkTwins(path) {
        const parts = path.split('/');
        let dir = '';
        for (let i = 0; i < parts.length; i++) {
            const last = i === parts.length - 1;
            const here = dir ? `${dir}/${parts[i]}` : parts[i];
            // A directory is checked once; the file name on every write. The listing decides, because an exact-name hit
            // proves nothing on a case-insensitive disk
            if (last || !verified.has(here)) {
                await assertNoCaseTwin(dir, parts[i]);
                if (!last) verified.add(here);
            }
            dir = here;
        }
    }

    async function statPath(path) {
        let info;
        try { info = await api().stat(abs(path)); } catch (err) {
            if (isMissing(err)) return null;
            throw err;
        }
        if (!info || info.isDirectory) return null;
        const mtime = info.mtime instanceof Date ? info.mtime.getTime() : Number(info.mtime || 0);
        return { path, size: info.size || 0, version: versionOf(mtime, info.size || 0, info.ino), modifiedTime: isoOf(mtime) };
    }

    // The finished temporary file takes the target's place: through the file coordinator where a provider watches the folder, else a rename
    const put = (partial, target) => (coordinate?.replace ? coordinate.replace(partial, target) : api().rename(partial, target));

    const stubOf = (name) => `.${name}.icloud`;
    const STUB = /^\.(.+)\.icloud$/;

    async function walk(dir, out, evicted) {
        const entries = await names(abs(dir));
        if (!entries) return out;
        const present = new Set(entries.map((e) => e.name));
        for (const e of entries) {
            const rel = dir ? `${dir}/${e.name}` : e.name;
            const stub = icloud && !e.isDirectory && STUB.exec(e.name);
            if (stub) {
                // an evicted file: listed under its real name unless the real file is there too
                if (!present.has(stub[1])) { const real = dir ? `${dir}/${stub[1]}` : stub[1]; out.push(real); evicted.add(real); }
            } else if (e.name.startsWith('.')) continue;     // hidden files and folders (.DS_Store, ._ files, .Trashes): system files, outside the app's file access
            else if (e.isDirectory) await walk(rel, out, evicted);
            else if (e.isFile !== false && !e.name.endsWith(PART_SUFFIX)) out.push(rel);
        }
        return out;
    }

    // The entry for a file iCloud has evicted, or null
    async function evictedEntry(path) {
        if (!icloud) return null;
        const [dir, name] = splitPath(path);
        const info = await api().stat(abs(dir ? `${dir}/${stubOf(name)}` : stubOf(name))).catch(() => null);
        if (!info || info.isDirectory) return null;
        return { path, size: 0, version: 'evicted', modifiedTime: '' };
    }

    // Asks iCloud for an evicted file and waits until the real file is in place
    async function fetchEvicted(path) {
        if (!icloud.download) throw new StorageError(`${path} is in iCloud and not on this device yet`);
        await icloud.download(abs(path));
        const deadline = Date.now() + (icloud.timeoutMs ?? 120000);
        while (!(await api().exists(abs(path)))) {
            if (Date.now() > deadline) throw new StorageError(`iCloud has not finished downloading ${path}. Try again in a moment.`);
            await new Promise((r) => setTimeout(r, icloud.pollMs ?? 500));
        }
    }

    // Streaming needs file handles (the Tauri fs plugin's `open`: read(buffer), write(bytes), seek, close); a fs without them uses the helpers' fallback
    const canStream = typeof (fs || (typeof window !== 'undefined' ? window.__TAURI__?.fs : null))?.open === 'function';
    const canCopy = typeof (fs || (typeof window !== 'undefined' ? window.__TAURI__?.fs : null))?.copyFile === 'function';
    const store = {
        label, location: rootLabel || (rootName ? `${base.split(/[\\/]/).pop()} / ${rootName}` : base),
        capabilities: { [CAPABILITIES.rangeRead]: canStream, [CAPABILITIES.conditionalWrite]: false, [CAPABILITIES.cheapList]: true, [CAPABILITIES.realFolders]: true, [CAPABILITIES.move]: true, [CAPABILITIES.stream]: canStream, [CAPABILITIES.copy]: canCopy },

        async open({ create } = {}) {
            if (create) { await api().mkdir(rootDir, { recursive: true }); return true; }
            return Boolean(await api().exists(rootDir));
        },

        async list(prefix = '') {
            checkStorePrefix(prefix);
            // The whole tree in one call to the app where it offers one (the library folder: libraryLocation.js); the walk below is one call per
            // folder and one per file. Not for iCloud unless the listing reports the stubs (`listsEvicted`). A failed call falls back to the walk.
            if (listTree && (!icloud || icloud.listsEvicted)) {
                let rows = null;
                try { rows = await listTree(rootDir, prefix.replace(/\/$/, ''), Boolean(icloud)); } catch (_) { rows = null; }
                if (Array.isArray(rows)) return rows.map((r) => (r.evicted
                    ? { path: r.path, size: 0, version: 'evicted', modifiedTime: '' }
                    : { path: r.path, size: r.size || 0, version: versionOf(Number(r.mtime || 0), r.size || 0, r.ino), modifiedTime: isoOf(Number(r.mtime || 0)) }));
            }
            const evicted = new Set();
            const paths = await walk(prefix.replace(/\/$/, ''), [], evicted);
            return (await pool(paths, STAT_CONCURRENCY, (p) => (evicted.has(p) ? evictedEntry(p) : statPath(p)))).filter(Boolean);
        },

        async stat(path) { checkStorePath(path); return (await statPath(path)) || evictedEntry(path); },

        async read(path, { range } = {}) {
            checkStorePath(path);
            // A range through a file handle: only those bytes are read and sent to the page. A pack's summary is a few range reads of a file of
            // hundreds of MB; reading the whole file for each one made the first open of a library in a folder read gigabytes.
            if (range && canStream) {
                const start = Math.max(0, range.start ?? 0);
                if (range.end != null && range.end <= start) return new Uint8Array(0);
                const parts = [];
                let total = 0;
                for await (const c of store.readChunks(path, { range: { start, end: range.end }, chunkSize: range.end != null ? Math.min(8 << 20, Math.max(1, range.end - start)) : 1 << 20 })) { parts.push(c); total += c.length; }
                if (parts.length === 1) return parts[0];
                const out = new Uint8Array(total);
                let at = 0;
                for (const c of parts) { out.set(c, at); at += c.length; }
                return out;
            }
            let bytes;
            try { bytes = await api().readFile(abs(path)); } catch (err) {
                if (isMissing(err)) {
                    if (!(await evictedEntry(path))) throw new NotFoundError(`No such file: ${path}`);
                    await fetchEvicted(path);
                } else if (coordinate?.fetch) await coordinate.fetch(abs(path));   // a provider's file that is not on the device yet
                else throw err;
                bytes = await api().readFile(abs(path));
            }
            // An empty answer for a file that has a size is a cloud placeholder read as nothing: fetch it, read again
            if (coordinate?.fetch && !(bytes?.length) && ((await statPath(path))?.size || 0) > 0) { await coordinate.fetch(abs(path)); bytes = await api().readFile(abs(path)); }
            const whole = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            return range ? whole.slice(Math.max(0, range.start ?? 0), Math.min(whole.length, range.end ?? whole.length)) : whole.slice();
        },

        // Pieces of a file (a range of it), read through a file handle: never more than one piece in memory
        async *readChunks(path, { range, chunkSize = 1 << 20 } = {}) {
            checkStorePath(path);
            let fh;
            try { fh = await api().open(abs(path), { read: true }); } catch (err) {
                if (isMissing(err)) {
                    if (!(await evictedEntry(path))) throw new NotFoundError(`No such file: ${path}`);
                    await fetchEvicted(path);
                } else if (coordinate?.fetch) await coordinate.fetch(abs(path));
                else throw err;
                fh = await api().open(abs(path), { read: true });
            }
            try {
                const size = (await fh.stat()).size;
                let at = Math.max(0, range?.start ?? 0);
                const end = Math.min(size, range?.end ?? size);
                if (at > 0) await fh.seek(at, 0);
                while (at < end) {
                    const buf = new Uint8Array(Math.min(chunkSize, end - at));
                    let got = 0;
                    while (got < buf.length) {
                        const n = await fh.read(got ? buf.subarray(got) : buf);
                        if (!n) break;
                        got += n;
                    }
                    if (!got) break;
                    at += got;
                    yield got === buf.length ? buf : buf.slice(0, got);
                }
            } finally { await fh.close(); }
        },

        // The same temporary name and rename as write(), with the pieces written as they arrive; a failing piece source leaves no file
        async writeChunks(path, chunks, { ifVersion } = {}) {
            checkStorePath(path);
            await checkVersion(store, path, ifVersion, 'writing');
            await checkTwins(path);
            const [dir] = splitPath(path);
            if (dir) await api().mkdir(abs(dir), { recursive: true });
            const partial = `${abs(path)}${PART_SUFFIX}`;
            let fh = null;
            try {
                fh = await api().open(partial, { write: true, create: true, truncate: true });
                for await (const c of chunks) await writeAll(fh, c, writePiece);
                await fh.close(); fh = null;
                await put(partial, abs(path));
            } catch (err) {
                if (fh) { try { await fh.close(); } catch (_) {} }
                try { await api().remove(partial); } catch (_) {}
                throw err;
            }
            return { version: (await statPath(path)).version };
        },

        async write(path, bytes, { ifVersion } = {}) {
            checkStorePath(path);
            await checkVersion(store, path, ifVersion, 'writing');
            await checkTwins(path);
            const [dir] = splitPath(path);
            if (dir) await api().mkdir(abs(dir), { recursive: true });
            // Written under a temporary name and renamed, so an interrupted write never leaves a partial file
            const partial = `${abs(path)}${PART_SUFFIX}`;
            try {
                const data = await toBytes(bytes);
                if (writePiece && data.length > writePiece && canStream) {
                    const fh = await api().open(partial, { write: true, create: true, truncate: true });
                    try { await writeAll(fh, data, writePiece); } finally { await fh.close(); }
                } else await api().writeFile(partial, data);
                await put(partial, abs(path));
            } catch (err) {
                try { await api().remove(partial); } catch (_) {}
                throw err;
            }
            return { version: (await statPath(path)).version };
        },

        async delete(path, { ifVersion } = {}) {
            checkStorePath(path);
            await checkVersion(store, path, ifVersion, 'deleting');
            if (!(await statPath(path))) {
                if (!(await evictedEntry(path))) return false;
                const [stubDir, stubName] = splitPath(path);
                await api().remove(abs(stubDir ? `${stubDir}/${stubOf(stubName)}` : stubOf(stubName)));
                return true;
            }
            await (coordinate?.remove ? coordinate.remove(abs(path)) : api().remove(abs(path)));
            await pruneEmptyDirs(splitPath(path)[0]);
            return true;
        },

        // A file copy inside the folder (a local or iCloud folder used as the sync location): the bytes never pass through the app. Create only;
        // the size is checked by the caller (no content hash here).
        async copy(from, to, { ifVersion } = {}) {
            checkStorePath(from); checkStorePath(to);
            if (icloud && !(await statPath(from)) && (await evictedEntry(from))) await fetchEvicted(from);
            if (!(await statPath(from))) throw new NotFoundError(`No such file: ${from}`);
            const there = await store.stat(to);
            if (there || (ifVersion !== undefined && ifVersion !== null)) throw new ConflictError(`${to} already exists`, there ? there.version : null);
            await checkTwins(to);
            const [dir] = splitPath(to);
            if (dir) await api().mkdir(abs(dir), { recursive: true });
            await api().copyFile(abs(from), abs(to));
            const made = await statPath(to);
            return { version: made.version, size: made.size, contentHash: null, sourceHash: null };
        },

        // A rename on the same volume: the bytes, the mtime and the inode stay, so the version carries over. Never
        // replaces an existing file (rename would on Unix), so the destination is checked first and its case twins too.
        async move(from, to, { ifVersion } = {}) {
            checkStorePath(from);
            checkStorePath(to);
            await checkVersion(store, from, ifVersion, 'moving');
            if (from === to) return { version: (await store.stat(from))?.version };
            if (icloud && !(await statPath(from)) && (await evictedEntry(from))) await fetchEvicted(from);
            if (!(await statPath(from))) throw new NotFoundError(`No such file: ${from}`);
            if (await store.stat(to)) throw new ConflictError(`${to} already exists`);
            await checkTwins(to);
            const [dir] = splitPath(to);
            if (dir) await api().mkdir(abs(dir), { recursive: true });
            await (coordinate?.move ? coordinate.move(abs(from), abs(to)) : api().rename(abs(from), abs(to)));
            await pruneEmptyDirs(splitPath(from)[0]);
            return { version: (await statPath(to)).version };
        },
    };

    if (!canStream) { delete store.readChunks; delete store.writeChunks; }
    if (!canCopy) delete store.copy;

    // A folder holding only what the file manager leaves (Finder's .DS_Store, AppleDouble ._ files, Explorer's Thumbs.db and desktop.ini) counts as
    // empty: those files are never the library's, and leaving them kept emptied artist and album folders on the disk
    async function emptyOrLitter(dirPath) {
        const left = await names(dirPath);
        if (!left) return null;
        return left.every((e) => !e.isDirectory && isFileManagerLitter(e.name));
    }
    async function pruneEmptyDirs(dir) {
        while (dir) {
            if (!(await emptyOrLitter(abs(dir)))) break;
            try { await api().remove(abs(dir), { recursive: true }); } catch (_) { break; }
            verified.delete(dir);
            [dir] = splitPath(dir);
        }
    }
    /** After the library moved out (libraryLocation.moveLibrary): removes the root folder when nothing but file manager leftovers is in it. */
    store.removeRootIfEmpty = async () => {
        if (!(await emptyOrLitter(rootDir))) return false;
        try { await api().remove(rootDir, { recursive: true }); return true; } catch (_) { return false; }
    };
    return store;
}
