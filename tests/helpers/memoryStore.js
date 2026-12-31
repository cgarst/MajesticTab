// tests/helpers/memoryStore.js
// An in-memory store that follows the contract exactly, including versions, conditional writes and range reads.
// It is the reference the conformance suite runs against first, the stand-in for a backend in the tests of the sync
// engine, and a place to inject failures (`failNext`) to test retries and interrupted writes.
import './packWasm.mjs';   // builds and loads the .mpak code
import './libraryRules.mjs';   // a test that writes the library's files does it through the app's Rust
import { CAPABILITIES, NotFoundError, ConflictError, checkStorePath, checkStorePrefix, toBytes } from '../../src/storage/contract.js';

export function createMemoryStore({ label = 'memory', capabilities = {} } = {}) {
    const files = new Map();      // path -> { bytes, version, modifiedTime }
    let counter = 0;
    let opened = false;
    const failures = [];
    // The change feed: every write and delete is logged with a sequence number. A token is `m<seq>` (the last entry seen);
    // `feedFloor` is the oldest seq a token may still start from, so expiring the feed makes older tokens unknown.
    const log = [];
    let feedFloor = 0;
    const record = (path, kind) => log.push({ seq: ++counter, path, kind });

    const caps = {
        [CAPABILITIES.rangeRead]: true, [CAPABILITIES.conditionalWrite]: true,
        [CAPABILITIES.cheapList]: true, [CAPABILITIES.realFolders]: false, [CAPABILITIES.changeFeed]: true, [CAPABILITIES.move]: true, [CAPABILITIES.stream]: true, [CAPABILITIES.copy]: true, ...capabilities,
    };
    const entryOf = (path, f) => ({ path, size: f.bytes.length, version: f.version, modifiedTime: f.modifiedTime });
    const maybeFail = (op, path) => {
        const i = failures.findIndex((f) => f.op === op && (!f.path || path.startsWith(f.path)));
        if (i >= 0) throw failures.splice(i, 1)[0].error;
    };

    const store = {
        label, location: 'memory', capabilities: caps,
        /** Test hook: the next `op` ('write'|'read'|'delete'|'list') on a path under `path` throws `error`. */
        failNext(op, error = new Error('injected failure'), path = '') { failures.push({ op, error, path }); },
        /** Test hook: every file, for assertions. */
        dump() { return new Map([...files].map(([p, f]) => [p, f.bytes])); },
        /** Test hook: the feed forgets its history, so every token issued so far reads as unknown. */
        expireFeed() { feedFloor = counter; log.length = 0; },

        async open({ create } = {}) {
            if (!opened && !create) return false;
            opened = true;
            return true;
        },

        async list(prefix = '') {
            checkStorePrefix(prefix);
            maybeFail('list', prefix);
            return [...files].filter(([p]) => p.startsWith(prefix)).map(([p, f]) => entryOf(p, f));
        },

        async stat(path) {
            checkStorePath(path);
            const f = files.get(path);
            return f ? entryOf(path, f) : null;
        },

        async read(path, { range } = {}) {
            checkStorePath(path);
            maybeFail('read', path);
            const f = files.get(path);
            if (!f) throw new NotFoundError(`No such file: ${path}`);
            if (!range) return f.bytes.slice();
            const start = Math.max(0, range.start ?? 0);
            const end = Math.min(f.bytes.length, range.end ?? f.bytes.length);
            return f.bytes.slice(start, Math.max(start, end));
        },

        async write(path, bytes, { ifVersion } = {}) {
            checkStorePath(path);
            maybeFail('write', path);
            const f = files.get(path);
            if (ifVersion !== undefined) {
                const current = f ? f.version : null;
                if (current !== ifVersion) throw new ConflictError(`Version mismatch writing ${path}`, current);
            }
            const stored = { bytes: new Uint8Array(await toBytes(bytes)), version: `v${++counter}`, modifiedTime: new Date().toISOString() };
            files.set(path, stored);
            record(path, 'changed');
            return { version: stored.version };
        },

        async delete(path, { ifVersion } = {}) {
            checkStorePath(path);
            maybeFail('delete', path);
            const f = files.get(path);
            if (ifVersion !== undefined && (f ? f.version : null) !== ifVersion) {
                throw new ConflictError(`Version mismatch deleting ${path}`, f ? f.version : null);
            }
            const removed = files.delete(path);
            if (removed) record(path, 'removed');
            return removed;
        },
    };

    if (caps[CAPABILITIES.changeFeed]) {
        store.changesSince = async function changesSince(token) {
            maybeFail('changesSince', '');
            const now = { token: `m${counter}` };
            const since = typeof token === 'string' && /^m\d+$/.test(token) ? Number(token.slice(1)) : null;
            if (since === null || since < feedFloor || since > counter) return { changes: null, ...now };
            const latest = new Map();
            for (const entry of log) if (entry.seq > since) latest.set(entry.path, entry.kind);
            return { changes: [...latest].map(([path, kind]) => ({ path, kind })), ...now };
        };
    }
    if (caps[CAPABILITIES.stream]) {
        store.readChunks = async function* readChunks(path, { range, chunkSize = 1 << 20 } = {}) {
            checkStorePath(path);
            maybeFail('read', path);
            const f = files.get(path);
            if (!f) throw new NotFoundError(`No such file: ${path}`);
            const start = Math.max(0, range?.start ?? 0);
            const end = Math.min(f.bytes.length, range?.end ?? f.bytes.length);
            for (let at = start; at < end; at += chunkSize) yield f.bytes.slice(at, Math.min(end, at + chunkSize));
        };
        store.writeChunks = async function writeChunks(path, chunks, { ifVersion } = {}) {
            checkStorePath(path);
            maybeFail('write', path);
            const f = files.get(path);
            if (ifVersion !== undefined && (f ? f.version : null) !== ifVersion) throw new ConflictError(`Version mismatch writing ${path}`, f ? f.version : null);
            const parts = [];
            let total = 0;
            for await (const c of chunks) { parts.push(c.slice()); total += c.length; }
            const bytes = new Uint8Array(total);
            let at = 0;
            for (const c of parts) { bytes.set(c, at); at += c.length; }
            const now = files.get(path);
            if (ifVersion !== undefined && (now ? now.version : null) !== ifVersion) throw new ConflictError(`Version mismatch writing ${path}`, now ? now.version : null);
            const stored = { bytes, version: `v${++counter}`, modifiedTime: new Date().toISOString() };
            files.set(path, stored);
            record(path, 'changed');
            return { version: stored.version };
        };
    }
    if (caps[CAPABILITIES.move]) {
        store.move = async function move(from, to, { ifVersion } = {}) {
            checkStorePath(from);
            checkStorePath(to);
            maybeFail('move', from);
            const f = files.get(from);
            if (!f) throw new NotFoundError(`No such file: ${from}`);
            if (ifVersion !== undefined && f.version !== ifVersion) throw new ConflictError(`Version mismatch moving ${from}`, f.version);
            if (from === to) return { version: f.version };
            if (files.has(to)) throw new ConflictError(`${to} already exists`, files.get(to).version);
            files.delete(from);
            files.set(to, { ...f, version: `v${++counter}` });
            record(from, 'removed');
            record(to, 'changed');
            return { version: files.get(to).version };
        };
    }
    if (caps[CAPABILITIES.copy]) {
        store.copy = async function copy(from, to, { ifVersion } = {}) {
            checkStorePath(from);
            checkStorePath(to);
            maybeFail('copy', from);
            const f = files.get(from);
            if (!f) throw new NotFoundError(`No such file: ${from}`);
            const t = files.get(to);
            if (ifVersion !== undefined && (t ? t.version : null) !== ifVersion) throw new ConflictError(`Version mismatch copying to ${to}`, t ? t.version : null);
            const stored = { bytes: f.bytes.slice(), version: `v${++counter}`, modifiedTime: new Date().toISOString() };
            files.set(to, stored);
            record(to, 'changed');
            return { version: stored.version, size: stored.bytes.length };
        };
    }
    return store;
}
