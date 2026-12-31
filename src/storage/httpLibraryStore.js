// storage/httpLibraryStore.js
// A library on a server the user hosts (the MajesticTab Library Protocol, version 1; the Google Drive server is
// build/cloud-library/), as a store (storage/contract.js). The protocol itself (requests, retries, pieces, uploads) is
// the app's Rust, the library-server crate in build/tauri/src-tauri: this only asks it through the app's commands.
import { BadPathError, ConflictError, NotFoundError, StorageError, checkStorePath, checkStorePrefix, toBytes, pool } from './contract.js';

function errorOf(error) {
    if (error instanceof Error) return error;
    const { code, message = String(error), current = null } = typeof error === 'object' && error ? error : {};
    if (code === 'conflict') return new ConflictError(message, current);
    if (code === 'not_found') return new NotFoundError(message);
    if (code === 'bad_path') return new BadPathError(message);
    const out = new StorageError(message);
    if (code) out.code = code;
    return out;
}

// what the commands send back with bytes: the header's length (32 bits, little end first), the header as JSON, the bytes
function unframe(raw) {
    const all = raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw);
    const length = new DataView(all.buffer, all.byteOffset).getUint32(0, true);
    return [JSON.parse(new TextDecoder().decode(all.subarray(4, 4 + length))), all.subarray(4 + length)];
}

const logged = new WeakSet(), watched = new WeakSet();   // one listener for each app and page

// Tells the app when the page is left and brought back: a phone app that is left can be suspended and its connections
// cut, so what fails then is asked again once it is back
function watchPresence(page, tauri) {
    if (!page?.addEventListener || !tauri || watched.has(page)) return;
    watched.add(page);
    const tell = () => { tauri.core.invoke('library_server_presence', { hidden: page.visibilityState === 'hidden' })?.catch?.(() => {}); };
    page.addEventListener('visibilitychange', tell);
    tell();
}

/** `tauri` is the app's `__TAURI__`. */
export function createHttpLibraryStore({ url, key, tauri = globalThis.window?.__TAURI__, page = globalThis.document }) {
    let info = null;
    watchPresence(page, tauri);
    if (tauri?.event && !logged.has(tauri)) {
        logged.add(tauri);
        // a failed request goes into the app's log (utils/appLog.js)
        tauri.event.listen('library-server-log', ({ payload }) => console.warn(payload))?.catch?.(() => {});
    }

    async function run(command, args, options) {
        if (!tauri) throw new StorageError('A library on a server needs the MajesticTab app');
        try { return await tauri.core.invoke(command, args, options); } catch (err) { throw errorOf(err); }
    }
    const call = (op, args = {}) => run('library_server_call', { url, key, op, args });

    async function hello() {
        info ||= await call('hello');
        return info;
    }

    const condition = (ifVersion) => (ifVersion === undefined ? {} : { ifVersion });

    return {
        label: 'your cloud library',
        location: 'MajesticTab',
        capabilities: { rangeRead: true, conditionalWrite: false, cheapList: false, realFolders: true, move: true, copy: true },
        async open() {
            const said = await hello();
            this.label = said.label || this.label;
            this.capabilities.conditionalWrite = !!said.capabilities?.conditionalWrite;
            return true;
        },
        list: async (prefix = '') => call('list', { prefix: checkStorePrefix(prefix) }),
        stat: async (path) => call('stat', { path: checkStorePath(path) }),
        /** Whether the server takes changes made with this key. A server that does not say takes them. */
        canWrite: async () => (await hello()).capabilities?.write !== false,
        /** Whether a file's version is the SHA-256 of its bytes, where it is 64 hex digits. */
        sha256Versions: async () => !!(await hello()).capabilities?.sha256Versions,
        limits: async () => (await hello()).limits,
        /** A request that does nothing, to start the server before it is needed. */
        ping: () => call('ping'),
        async read(path, { range, onBytes, onVersion } = {}) {
            checkStorePath(path);
            if (!tauri) throw new StorageError('A library on a server needs the MajesticTab app');
            let told = 0, done = false;
            const channel = new tauri.core.Channel();
            channel.onmessage = (n) => { if (!done) { told += n; onBytes?.(n); } };
            const [header, bytes] = unframe(await run('library_server_read', { url, key, path, start: Math.max(0, range?.start ?? 0), end: range?.end ?? null, onBytes: channel }));
            done = true;
            if (told < bytes.length) onBytes?.(bytes.length - told);   // the last counts may arrive after the bytes
            onVersion?.(header.version);
            return bytes;
        },
        async write(path, data, { ifVersion } = {}) {
            checkStorePath(path);
            const about = { url, key, path, ...condition(ifVersion) };
            return run('library_server_write', await toBytes(data), { headers: { 'mt-write': encodeURIComponent(JSON.stringify(about)) } });
        },
        async delete(path, { ifVersion } = {}) {
            return (await call('delete', { path: checkStorePath(path), ...condition(ifVersion) })).removed;
        },
        async move(from, to, { ifVersion } = {}) {
            const out = await call('move', { from: checkStorePath(from), to: checkStorePath(to), ...condition(ifVersion) });
            return { version: out.version };
        },
        async copy(from, to, { ifVersion } = {}) {
            const out = await call('copy', { from: checkStorePath(from), to: checkStorePath(to), ...condition(ifVersion) });
            return { version: out.version, size: out.size };
        },
        /** Reads many small files in few requests; `each(path, bytes)` gets every one that exists. */
        async readMany(paths, each) {
            const size = (await hello()).limits?.batchFiles || paths.length || 1;
            const batches = [];
            for (let i = 0; i < paths.length; i += size) batches.push(paths.slice(i, i + size));
            await pool(batches, 4, async (batch) => {
                const [{ files }, bytes] = unframe(await run('library_server_read_many', { url, key, paths: batch }));
                let at = 0;
                for (const file of files) await each(file.path, bytes.slice(at, at += file.length));
            });
        },
        /** Every JSON file in one reply, where the server has it: [{ path, version, text }], or null. */
        details: () => call('details'),
    };
}
