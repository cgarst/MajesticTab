// storage/httpLibraryStore.js
// A library on a server the user hosts (the MajesticTab Library Protocol, version 1; the Google Drive server is
// build/cloud-library/). Every call is a POST of JSON to one address, with the key in the body. The contract is
// storage/contract.js.
import { BadPathError, ConflictError, NotFoundError, StorageError, checkStorePath, checkStorePrefix, toBytes, pool } from './contract.js';

const PART = 3 * 8192;   // base64 is built in pieces whose size is a multiple of three
const GATHERED = 1048576;   // reads shorter than this wait a moment to share a request
const GATHER_MS = 10;
const READ_PIECE = 4 * 1048576;   // smaller than the server's limit: pieces of this size side by side arrive fastest

function toBase64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += PART) out += btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + PART)));
    return out;
}
function fromBase64(text) {
    const raw = atob(text);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
}
async function gunzip(base64) {
    const stream = new Blob([fromBase64(base64)]).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
}

function errorOf(error) {
    const { code, message = 'The library server failed', current = null } = error || {};
    if (code === 'conflict') return new ConflictError(message, current);
    if (code === 'not_found') return new NotFoundError(message);
    if (code === 'bad_path') return new BadPathError(message);
    const out = new StorageError(code === 'unauthorized' ? 'The library server did not accept the key' : message);
    out.code = code;
    return out;
}

export function createHttpLibraryStore({ url, key, fetch: send = (...a) => globalThis.fetch(...a), wait = (ms) => new Promise((r) => setTimeout(r, ms)), page = globalThis.document }) {
    let info = null;
    // A phone app that is left can be suspended and its connections cut, so what fails then says nothing about the server
    let left = 0;   // how often the app has been left
    page?.addEventListener?.('visibilitychange', () => { if (page.visibilityState === 'hidden') left++; });
    const inFront = () => new Promise((resolve) => {
        if (page?.visibilityState !== 'hidden') return resolve();
        const back = () => {
            if (page.visibilityState === 'hidden') return;
            page.removeEventListener('visibilitychange', back);
            resolve();
        };
        page.addEventListener('visibilitychange', back);
    });
    // one limit for every file being read at once, as the server limits its runs per person and not per file
    let reading = 0;
    const queue = [];
    async function inTurn(run) {
        const max = info?.limits?.parallelReads || 1;
        if (reading >= max) await new Promise((r) => queue.push(r));
        else reading++;
        try { return await run(); } finally {
            const next = queue.shift();
            if (next) next(); else reading--;
        }
    }

    // `safe` calls change nothing, so a lost reply is asked for again
    async function call(op, body = {}, { safe = false } = {}) {
        let seen = left, away = page?.visibilityState === 'hidden';
        for (let attempt = 1; ; attempt++) {
            let reply;
            try {
                const response = await send(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ v: 1, key, op, gzip: typeof DecompressionStream === 'function', ...body }) });
                reply = JSON.parse(await response.text());
            } catch (err) {
                console.warn(`[library] a ${op} request failed, attempt ${attempt}${page?.visibilityState === 'hidden' ? ', app left' : ''}:`, err?.message || err);
                if (safe && attempt < 3) { await wait(1000 * attempt); continue; }
                // the app was left during these attempts: once it is in front again, they start over
                if (safe && (away || left !== seen)) {
                    await inFront();
                    seen = left; away = false; attempt = 0;
                    continue;
                }
                throw new StorageError(`The library server could not be reached: ${err?.message || err}`, { cause: err });
            }
            if (reply.gz) reply = await gunzip(reply.gz);
            if (reply.ok) return reply;
            // a busy server did not run the request, so it is safe to send again
            if (reply.error?.code === 'rate_limited' && attempt < 4) { await wait(1000 * (reply.error.retryAfter || 5)); continue; }
            throw errorOf(reply.error);
        }
    }

    async function hello() {
        info ||= await call('hello', {}, { safe: true });
        return info;
    }

    const stat = async (path) => (await call('stat', { path: checkStorePath(path) }, { safe: true })).file;

    // Small reads asked for together (the entries of a pack) go in one request: each request costs seconds
    let gathering = [];

    async function send1(items, path) {
        // tabs, audio and packs are already compressed: asking the server to compress them only takes time
        const plain = path.endsWith('.json') ? {} : { gzip: false };
        return (await inTurn(() => call('read', { items, ...plain }, { safe: true }))).items;
    }

    async function flush() {
        const { limits } = info;
        const waiting = gathering;
        gathering = [];
        const batches = [];
        let batch = null, room = 0;
        for (const one of waiting) {
            const json = one.ask.path.endsWith('.json');
            if (!batch || batch.length >= limits.batchFiles || one.ask.length > room || json !== batch[0].ask.path.endsWith('.json')) {
                batches.push(batch = []);
                room = limits.readBytes;
            }
            batch.push(one);
            room -= one.ask.length;
        }
        for (const group of batches) {
            send1(group.map((o) => o.ask), group[0].ask.path).then(async (items) => {
                // the server may answer only the first ones; the rest are asked for again
                for (const [i, one] of group.entries()) one.resolve(items[i] ?? (await send1([one.ask], one.ask.path))[0]);
            }).catch((err) => group.forEach((o) => o.reject(err)));
        }
    }

    function gathered(ask) {
        return new Promise((resolve, reject) => {
            if (!gathering.length) setTimeout(flush, GATHER_MS);
            gathering.push({ ask, resolve, reject });
        });
    }

    async function readItem(path, offset, length) {
        await hello();
        const ask = { path, offset, length };
        const item = length < GATHERED ? await gathered(ask) : (await send1([ask], path))[0];
        if (item.error) throw errorOf(item.error);
        return { ...item, data: fromBase64(item.data) };
    }

    // The bytes from `start` to `end`, the first piece first and the rest side by side. Null when the file changed meanwhile.
    async function readPieces(path, start, end, onBytes = () => {}, onVersion = () => {}) {
        const { limits } = await hello();
        const piece = Math.min(limits.readBytes, READ_PIECE);
        const first = await readItem(path, start, end === undefined ? piece : Math.min(piece, Math.max(0, end - start)));
        onVersion(first.version);
        const from = Math.min(start, first.size);
        const to = Math.max(from, Math.min(first.size, end ?? first.size));
        const out = new Uint8Array(to - from);
        out.set(first.data.subarray(0, out.length));
        onBytes(Math.min(first.data.length, out.length));
        const rest = [];
        for (let at = from + first.data.length; at < to; at += piece) rest.push(at);
        const same = await pool(rest, limits.parallelReads, async (at) => {
            let done = 0;
            const want = Math.min(piece, to - at);
            while (done < want) {
                const next = await readItem(path, at + done, want - done);
                if (next.version !== first.version || !next.data.length) return false;
                out.set(next.data, at + done - from);
                done += next.data.length;
                onBytes(next.data.length);
            }
            return true;
        });
        return same.every(Boolean) ? out : null;
    }

    async function upload(path, data, ifVersion) {
        const size = data.size ?? data.byteLength;
        const begun = await call('uploadBegin', { path, size });
        const { uploadId, partBytes } = begun;
        try {
            let sent = false;
            if (begun.upload) {
                try {
                    const response = await send(begun.upload.url, { method: begun.upload.method, headers: begun.upload.headers, body: data });
                    sent = response.status >= 200 && response.status < 300;
                } catch { sent = false; /* sent through the server instead */ }
            }
            if (!sent) {
                for (let offset = 0; offset < size; offset += partBytes) {
                    const part = data.slice(offset, Math.min(size, offset + partBytes));
                    await call('uploadPart', { uploadId, offset, data: toBase64(await toBytes(part)) }, { safe: true });
                }
            }
            return await call('uploadCommit', { uploadId, ...(ifVersion === undefined ? {} : { ifVersion }) }, { safe: true });
        } catch (err) {
            await call('uploadAbort', { uploadId }).catch(() => {});
            throw err;
        }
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
        async list(prefix = '') {
            const under = checkStorePrefix(prefix);
            const files = [];
            let cursor = null;
            do {
                const page = await call('list', { prefix: under, cursor }, { safe: true });
                files.push(...page.files);
                cursor = page.cursor;
            } while (cursor);
            return files;
        },
        stat,
        /** Whether a file's version is the SHA-256 of its bytes, where it is 64 hex digits. */
        sha256Versions: async () => !!(await hello()).capabilities?.sha256Versions,
        limits: async () => (await hello()).limits,
        /** A request that does nothing, to start the server before it is needed. */
        ping: () => call('hello'),
        async read(path, { range, onBytes, onVersion } = {}) {
            checkStorePath(path);
            for (let attempt = 0; attempt < 3; attempt++) {
                const bytes = await readPieces(path, Math.max(0, range?.start ?? 0), range?.end, onBytes, onVersion);
                if (bytes) return bytes;
            }
            throw new StorageError(`${path} kept changing while it was being read`);
        },
        async write(path, data, { ifVersion } = {}) {
            checkStorePath(path);
            const { limits } = await hello();
            const size = data.size ?? data.byteLength;
            const out = size > limits.writeBytes
                ? await upload(path, data, ifVersion)
                : await call('write', { path, data: toBase64(await toBytes(data)), ...condition(ifVersion) });
            return { version: out.version };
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
            const { limits } = await hello();
            const batches = [];
            for (let i = 0; i < paths.length; i += limits.batchFiles) batches.push(paths.slice(i, i + limits.batchFiles));
            await pool(batches, 4, async (batch) => {
                let todo = batch;
                while (todo.length) {
                    const { items } = await call('read', { items: todo.map((path) => ({ path })) }, { safe: true });
                    for (const item of items) {
                        if (item.error) continue;
                        const data = fromBase64(item.data);
                        await each(item.path, data.length < item.size ? await this.read(item.path) : data);
                    }
                    if (!items.length) break;
                    todo = todo.slice(items.length);
                }
            });
        },
        /** Every JSON file in one reply, where the server has it: [{ path, version, text }], or null. */
        async details() {
            if (!(await hello()).capabilities?.details) return null;
            let out;
            for (let attempt = 0; attempt < 5; attempt++) {
                out = await call('details', {}, { safe: true });
                if (!out.missing) break;
            }
            return out.items;
        },
    };
}
