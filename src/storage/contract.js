// storage/contract.js
// The one interface every storage backend (local folder, iCloud folder, S3, WebDAV, Google Drive) implements, so the
// sync engine and the pack reader can work with paths and never with a provider's ids, listings or folder handles.
//
// A store is a flat set of files addressed by '/'-separated paths ("packs/<id>/manifest.json"). Folders are not objects:
// they exist while a file is under them. Adapters that need real folders (a local folder, WebDAV, Drive) create and prune
// them behind this interface.
//
//   label: string                                  for messages ("your S3 bucket")
//   location: string                               for the UI ("bucket / MajesticTab")
//   capabilities: { rangeRead, conditionalWrite, cheapList, realFolders }   see CAPABILITIES
//   open({ create }) -> boolean                    resolves the root; false when absent and !create
//   list(prefix = '') -> [{ path, size, version, modifiedTime }]   every file under prefix, recursively, in no set order
//   stat(path) -> { path, size, version, modifiedTime } | null
//   read(path, { range: { start, end } }?) -> Uint8Array          end is exclusive; throws NotFoundError
//   write(path, bytes, { ifVersion }?) -> { version }             bytes may be Uint8Array or Blob; creates folders; replaces atomically
//   delete(path, { ifVersion }?) -> boolean                       true when a file was removed; absent is not an error
//   changesSince(token)?  -> { changes, token }                   only on a store with the `changeFeed` capability, see below
//   move(from, to, { ifVersion }?)? -> { version }                only on a store with the `move` capability, see below; callers use moveFile()
//
// Versions are opaque strings (an ETag, a generation, "mtime:size"). Only equality means anything. A write with
// `ifVersion: string` succeeds only while the file still has that version; `ifVersion: null` only while the file does
// not exist. Failing either throws ConflictError and changes nothing. Omitting ifVersion overwrites without a check.
// A backend with `conditionalWrite: false` still honours ifVersion by checking before it writes, which narrows the race
// without closing it; callers that need the guarantee read the capability.
//
// Change feed (optional). `changesSince(token)` answers "what changed since this token" without a full list(). It returns
// `{ changes: [{ path, kind: 'changed' | 'removed' }], token }`: each path once, with its latest kind (a path written and
// then deleted is 'removed'; a path that is new counts as 'changed'), and a fresh token to ask with next time. When the
// store cannot say (no token yet, the token is older than the feed keeps, or the store rejects it) it returns
// `{ changes: null, token }`: "unknown", with a fresh starting token. The caller then does a full list() and diffs it
// against its own baseline (see changeFeed.js). A token is opaque and belongs to one location; nothing is written to the store.
// A store without the `changeFeed` capability has no changesSince method at all.
//
// Move (optional). `move(from, to, { ifVersion })` renames one file inside the store. `ifVersion` is the version `from` must
// still have. It throws NotFoundError when `from` is absent, ConflictError when `to` already exists (a move never
// overwrites) or `from` has another version, and BadPathError for an unsafe path. It returns the version of `to`. Moving
// a path onto itself changes nothing. A store without the `move` capability has no move method; callers use moveFile(),
// which falls back to copy, verify, then delete the source, so the source is never removed before the copy is checked.
//
// Copy (optional, the cloud hand-over: "copy in the cloud"). `copy(from, to, { ifVersion })` copies one file inside the store, on the service's
// side (S3 CopyObject, Drive files.copy, WebDAV COPY, a file copy in a local folder), so no byte travels through the device. `ifVersion` is the
// version `to` must have (null: `to` must not exist). It throws NotFoundError when `from` is absent and ConflictError when `to` is in the way.
// It returns { version, size, contentHash?, sourceHash? }: the copy's version and size, and, where the service reports one, the content hash of
// the copy and of the source (Drive's md5Checksum, S3's ETag of a single-part object), which match for a faithful copy. A store without the
// `copy` capability has no copy method, and callers upload instead.
//
// Streaming (optional). `readChunks(path, { range, chunkSize })` returns an async iterable of Uint8Array pieces of the file (or of the
// range) and `writeChunks(path, chunks, { ifVersion })` writes an (async) iterable of pieces as one file, atomically like write(); both exist only
// on a store with the `stream` capability, and neither holds the whole file in memory. Callers use the readChunks()/writeChunks() functions below,
// which fall back to range reads and to one write of the collected pieces (a Blob where there is one) on a store without the capability.
//
// Writes are atomic per file: a reader sees the old bytes or the new bytes, never a mixture. A pack in directory form
// (SPEC section 3.2) relies on that and on writing manifest.json last.

/** What an adapter can do beyond the minimum. Callers branch on these, never on the provider name. */
export const CAPABILITIES = Object.freeze({
    /** read(path, { range }) fetches only those bytes (S3, WebDAV, Drive, local files). Without it the adapter reads the whole file and slices. */
    rangeRead: 'rangeRead',
    /** write/delete with ifVersion is enforced by the server (If-Match, If-None-Match, generation match), not by a check-then-write. */
    conditionalWrite: 'conditionalWrite',
    /** list(prefix) is one cheap call (S3 listing, a directory read). False for Drive, where every folder level is a query. */
    cheapList: 'cheapList',
    /** Files are visible to the user as real files and folders and may be edited or moved outside the app. */
    realFolders: 'realFolders',
    /** changesSince(token) is available (Drive's changes.list, WebDAV sync-collection). Without it callers always take a full list(). */
    changeFeed: 'changeFeed',
    /** move(from, to) is one native step (a rename, one transaction). Without it moveFile() copies, verifies and then deletes. */
    move: 'move',
    /** copy(from, to) copies a file on the service's side, with no bytes through the device. Without it callers upload. */
    copy: 'copy',
    /** readChunks(path) and writeChunks(path, chunks) move a file in pieces, so a large file is never held whole (a local file, memory). Without it the helpers fall back. */
    stream: 'stream',
});

export class StorageError extends Error {
    constructor(message, options) { super(message, options); this.name = this.constructor.name; }
}
/** read() of a path that holds no file. */
export class NotFoundError extends StorageError {}
/** A write or delete whose ifVersion no longer matches. `current` is the version now stored, or null when absent. */
export class ConflictError extends StorageError {
    constructor(message, current = null) { super(message); this.current = current; }
}
/** A path an adapter cannot or must not store (see checkStorePath). */
export class BadPathError extends StorageError {}

const SEGMENT_BAD = /[\\\u0000-\u001f\u007f:*?"<>|]/;

/**
 * Throws BadPathError unless `path` is a safe store path: no leading or trailing slash, no empty, "." or ".." segments,
 * no backslash, control character or character that Windows, WebDAV or an S3 key listing mishandles. Every adapter calls
 * this first, so a name that works on one backend works on all of them.
 */
export function checkStorePath(path) {
    if (typeof path !== 'string' || !path) throw new BadPathError('Path is empty');
    if (path.length > 900) throw new BadPathError(`Path is too long: ${path.slice(0, 40)}…`);
    for (const segment of path.split('/')) {
        if (!segment || segment === '.' || segment === '..') throw new BadPathError(`Unsafe path: ${path}`);
        if (SEGMENT_BAD.test(segment)) throw new BadPathError(`Unsafe character in path: ${path}`);
        if (segment.length > 200) throw new BadPathError(`Path segment is too long: ${path}`);
        if (/[ .]$/.test(segment)) throw new BadPathError(`Path segment ends in a space or dot: ${path}`);
    }
    return path;
}

/** Throws unless `prefix` is '' or a safe path ending in '/'. */
export function checkStorePrefix(prefix) {
    if (prefix === '' || prefix == null) return '';
    if (!prefix.endsWith('/')) throw new BadPathError(`A prefix must end in "/": ${prefix}`);
    checkStorePath(prefix.slice(0, -1));
    return prefix;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

export const readText = async (store, path) => decoder.decode(await store.read(path));
export const readJson = async (store, path) => JSON.parse(await readText(store, path));
export const writeText = (store, path, text, options) => store.write(path, encoder.encode(text), options);
export const writeJson = (store, path, value, options) => writeText(store, path, JSON.stringify(value), options);

/** The value of a read that may find nothing: the bytes, or null when the file is absent. */
export async function readIfExists(store, path, options) {
    try { return await store.read(path, options); } catch (err) {
        if (err instanceof NotFoundError) return null;
        throw err;
    }
}

/** Reads and parses JSON if the file exists, or returns null when absent. */
export async function readJsonIfExists(store, path) {
    const bytes = await readIfExists(store, path);
    return bytes ? JSON.parse(decoder.decode(bytes)) : null;
}

/** Sentinel returned from an `updateJson` callback to skip the write when nothing changed. */
export const UNCHANGED = Symbol('updateJson.UNCHANGED');

/**
 * Read-modify-write one small file (library.json) so that two devices cannot silently overwrite each other. `change`
 * gets the parsed current value (or null) and returns the new value (or `UNCHANGED` to skip writing). A ConflictError reloads and retries.
 * Returns the written (or existing) version.
 */
export async function updateJson(store, path, change, { attempts = 5 } = {}) {
    for (let attempt = 0; ; attempt++) {
        const entry = await store.stat(path);
        const current = entry ? JSON.parse(await readText(store, path)) : null;
        const next = await change(current);
        if (next === UNCHANGED) return entry ? entry.version : null;
        try {
            return (await writeJson(store, path, next, { ifVersion: entry ? entry.version : null })).version;
        } catch (err) {
            if (!(err instanceof ConflictError) || attempt >= attempts - 1) throw err;
        }
    }
}

export const byteLengthOf = (data) => (typeof Blob !== 'undefined' && data instanceof Blob ? data.size : data.byteLength);
export const toBytes = async (data) => (typeof Blob !== 'undefined' && data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data);

/**
 * Writes the files of one pack in directory form (SPEC section 3.2) under `dir` ("packs/<id>"): every file except
 * manifest.json first, manifest.json last, so a pack with a manifest is a complete pack. `files` maps relative path to bytes (Uint8Array or Blob).
 * Files that are already in the store with the same size are skipped when `skipSameSize` (audio, which is Stored and large).
 */
export async function writePackDir(store, dir, files, { skipSameSize = false, onProgress, manifestIfVersion } = {}) {
    checkStorePath(dir);
    const paths = Object.keys(files).filter((p) => p !== 'manifest.json');
    let done = 0;
    for (const rel of paths) {
        const full = `${dir}/${rel}`;
        const bytes = files[rel];
        const existing = skipSameSize ? await store.stat(full) : null;
        if (!existing || existing.size !== byteLengthOf(bytes)) await store.write(full, bytes);
        onProgress?.(++done, paths.length + 1);
    }
    if (!files['manifest.json']) throw new StorageError('A pack needs a manifest.json');
    // manifestIfVersion: null = a new pack only, a string = replace exactly that manifest (two devices editing one pack)
    await store.write(`${dir}/manifest.json`, files['manifest.json'], manifestIfVersion === undefined ? undefined : { ifVersion: manifestIfVersion });
    onProgress?.(paths.length + 1, paths.length + 1);
}

/** Removes a pack directory, manifest first, so a half-removed pack reads as absent rather than as a broken pack. */
export async function deletePackDir(store, dir) {
    checkStorePath(dir);
    await store.delete(`${dir}/manifest.json`);
    for (const entry of await store.list(`${dir}/`)) await store.delete(entry.path);
}

/**
 * Moves one file from `from` to `to` on any store. Uses the store's own `move` when it has the capability; otherwise copies,
 * verifies the copy (size, and that the source was not changed meanwhile), and only then deletes the source, with the
 * source version as the condition. A failure before the delete leaves the source untouched; a copy that fails
 * verification is removed again. Reads the file whole, so a very large file costs its size in memory on the fallback path.
 * Never overwrites: an existing `to` is a ConflictError. Case-only renames on a case-insensitive store need a native move.
 * Returns { version } of `to`.
 */
export async function moveFile(store, from, to, { ifVersion } = {}) {
    checkStorePath(from);
    checkStorePath(to);
    if (store.capabilities?.[CAPABILITIES.move] && typeof store.move === 'function') return store.move(from, to, { ifVersion });
    const source = await store.stat(from);
    if (!source) throw new NotFoundError(`No such file: ${from}`);
    if (ifVersion !== undefined && source.version !== ifVersion) throw new ConflictError(`Version mismatch moving ${from}`, source.version);
    if (from === to) return { version: source.version };
    const bytes = await store.read(from);
    let written;
    try { written = await store.write(to, bytes, { ifVersion: null }); } catch (err) {
        if (err instanceof ConflictError) throw new ConflictError(`${to} already exists`, err.current);
        throw err;
    }
    const copy = await store.stat(to);
    const after = await store.stat(from);
    if (!copy || copy.size !== source.size || bytes.length !== source.size || !after || after.version !== source.version) {
        // The copy is ours (written with ifVersion: null), so removing it cannot take anything the user had
        await store.delete(to, { ifVersion: written.version }).catch(() => {});
        if (after && after.version !== source.version) throw new ConflictError(`${from} changed while it was being moved`, after.version);
        throw new StorageError(`The copy of ${from} could not be verified; the original was kept`);
    }
    await store.delete(from, { ifVersion: source.version });
    return { version: copy.version };
}

export const STREAM_CHUNK = 1 << 20;

/**
 * The file (or `range`) as an async iterable of Uint8Array pieces of at most `chunkSize` bytes. Uses the store's own `readChunks` when it has the
 * `stream` capability; otherwise range reads (a store with `rangeRead`), otherwise one read handed out in pieces. Throws NotFoundError for a missing file.
 */
export async function* readChunks(store, path, { range, chunkSize = STREAM_CHUNK } = {}) {
    checkStorePath(path);
    if (store.capabilities?.[CAPABILITIES.stream] && typeof store.readChunks === 'function') { yield* store.readChunks(path, { range, chunkSize }); return; }
    const info = await store.stat(path);
    if (!info) throw new NotFoundError(`No such file: ${path}`);
    const start = Math.max(0, range?.start ?? 0);
    const end = Math.min(info.size, range?.end ?? info.size);
    if (store.capabilities?.[CAPABILITIES.rangeRead]) {
        for (let at = start; at < end; at += chunkSize) yield await store.read(path, { range: { start: at, end: Math.min(end, at + chunkSize) } });
        return;
    }
    const whole = await store.read(path);
    for (let at = start; at < end; at += chunkSize) yield whole.subarray(at, Math.min(end, at + chunkSize));
}

/**
 * Writes `chunks` (an iterable or async iterable of Uint8Array) as one file, with the same ifVersion rules as write(). Native on a store with the
 * `stream` capability (never more than a piece in memory); otherwise the pieces are collected into a Blob where there is one (so a browser can keep
 * them out of the page's memory) or one array, and written with write(). Returns { version }. A chunk source that throws writes nothing.
 */
export async function writeChunks(store, path, chunks, { ifVersion } = {}) {
    checkStorePath(path);
    if (store.capabilities?.[CAPABILITIES.stream] && typeof store.writeChunks === 'function') return store.writeChunks(path, chunks, { ifVersion });
    const parts = [];
    let total = 0;
    for await (const c of chunks) { parts.push(c.slice()); total += c.length; }
    if (typeof Blob !== 'undefined') return store.write(path, new Blob(parts), ifVersion === undefined ? {} : { ifVersion });
    const all = new Uint8Array(total);
    let at = 0;
    for (const c of parts) { all.set(c, at); at += c.length; }
    return store.write(path, all, ifVersion === undefined ? {} : { ifVersion });
}

/** Runs `fn` over `items` with at most `limit` in flight. */
export async function pool(items, limit, fn) {
    const out = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
    }));
    return out;
}

export { encoder as textEncoder, decoder as textDecoder };
