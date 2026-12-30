// storage/mediaCache.js
// Keeps the tabs and audio read from a library server on the device, so a song is downloaded once. A file is known by its
// path and version, so a changed one is read again; the oldest used are removed to stay under the limit. Text files are
// always read from the server, as they are edited in place. The device may clear the cache at any time.
import { sha256 } from '../mpak/core/index.js';

export const CACHE_LIMIT = 1024 * 1048576;
const CACHED = /\.(gp|gp3|gp4|gp5|gpx|pdf|mpak|m4a|mp4|mp3|aac|wav|flac|ogg|opus)$/i;
const SMALLEST_RANGE = 1048576;   // a shorter read is not worth a question about its version, unless the caller says which it is

/**
 * Makes `store.read` answer from the device where it can.
 * `place()` gives `{ fs, root }`; `onProgress(loaded, total, done, files)` counts the bytes and files of the downloads under way, all zero when there are none.
 * A short range (the index of a pack) adds its bytes but is not counted as a file.
 * Returns `{ idle() }`, which resolves once what was downloaded is written.
 */
export function withMediaCache(store, { place, limit = CACHE_LIMIT, onProgress = () => {} }) {
    const read = store.read.bind(store);
    const busy = new Map();   // key -> the read on its way
    const unwritten = new Map(); // key -> bytes still being written
    let index = null;         // key -> { size, used }
    let writing = Promise.resolve();
    let downloads = 0, loaded = 0, total = 0, files = 0, done = 0;
    const report = () => onProgress(Math.min(loaded, total), total, done, files);

    async function indexOf({ fs, root }) {
        index ||= (async () => {
            try { return JSON.parse(await fs.readTextFile(`${root}/index.json`)); } catch { return {}; }
        })();
        return index;
    }

    const inTurn = (run) => (writing = writing.then(run).catch((err) => console.warn('[library] could not keep a download', err)));
    const saveIndex = async ({ fs, root }) => fs.writeTextFile(`${root}/index.json`, JSON.stringify(await index));

    async function kept(at, key, size) {
        if (unwritten.has(key)) return unwritten.get(key).slice();
        const entry = (await indexOf(at))[key];
        if (!entry) return null;
        try {
            const bytes = await at.fs.readFile(`${at.root}/${key}`);
            if (bytes.length !== size) return null;   // cut off while it was written, or not written yet
            entry.used = Date.now();
            inTurn(() => saveIndex(at));
            return bytes;
        } catch { return null; }   // the device cleared it
    }

    function keep(at, key, bytes) {
        if (bytes.length > limit) return;
        unwritten.set(key, bytes);
        inTurn(async () => {
            const all = await indexOf(at);
            await at.fs.mkdir(at.root, { recursive: true });
            delete all[key];
            let held = Object.values(all).reduce((n, e) => n + e.size, bytes.length);
            for (const [old, e] of Object.entries(all).sort((a, b) => a[1].used - b[1].used)) {
                if (held <= limit) break;
                try { await at.fs.remove(`${at.root}/${old}`); } catch { /* already gone */ }
                delete all[old];
                held -= e.size;
            }
            // recorded first, so a file half written is still counted and in time removed
            all[key] = { size: bytes.length, used: Date.now() };
            await saveIndex(at);
            await at.fs.writeFile(`${at.root}/${key}`, bytes);
        }).finally(() => unwritten.delete(key));
    }

    async function download(path, options, size, onVersion) {
        const file = !options.range || size >= SMALLEST_RANGE ? 1 : 0;
        downloads++;
        total += size;
        files += file;
        report();
        let got = 0;
        const count = (n) => { got += n; loaded = Math.min(total, loaded + n); report(); options.onBytes?.(n); };
        try {
            return await read(path, { ...options, onBytes: count, onVersion });
        } finally {
            loaded += Math.max(0, size - got);
            done += file;
            if (!--downloads) { loaded = 0; total = 0; files = 0; done = 0; }
            report();
        }
    }

    async function cached(path, options) {
        let at, entry;
        try { at = await place(); } catch { return read(path, options); }
        entry = options.version ? options : store.known?.(path) || await store.stat(path);
        if (!entry) return read(path, options);   // the store says what is wrong
        const start = Math.min(options.range?.start ?? 0, entry.size);
        const end = Math.max(start, Math.min(options.range?.end ?? entry.size, entry.size));
        const key = await sha256(new TextEncoder().encode(`${path}\n${entry.version}\n${start}\n${end}`));
        const running = busy.get(key);
        if (running) return (await running).slice();
        const work = (async () => {
            const hit = await kept(at, key, end - start);
            if (hit) { options.onBytes?.(hit.length); return hit; }
            let found = entry.version;
            const bytes = await download(path, options, end - start, (v) => { found = v; });
            // changed since the version was noted: what arrived is not kept under the old one
            if (found !== entry.version) store.forget?.(path);
            else if (bytes.length === end - start) keep(at, key, bytes);
            return bytes;
        })();
        busy.set(key, work);
        try { return await work; } finally { busy.delete(key); }
    }

    store.read = async (path, options = {}) => {
        const { range } = options;
        const short = range && !options.version && !(range.end - (range.start ?? 0) >= SMALLEST_RANGE);
        return !CACHED.test(path) || short ? read(path, options) : cached(path, options);
    };
    return { idle: () => writing };
}
