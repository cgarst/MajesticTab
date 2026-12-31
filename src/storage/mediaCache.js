// storage/mediaCache.js
// Keeps the tabs and audio read from a library server on the device, so a song is downloaded once. A file is known by its
// path and version, so a changed one is read again; the oldest used are removed to stay under the limit. Text files are
// always read from the server, as they are edited in place. The device may clear the cache at any time.
import { sha256 } from '../utils/sha256.js';

export const CACHE_LIMIT = 1024 * 1048576;
const CACHED = /\.(gp|gp3|gp4|gp5|gpx|pdf|mpak|m4a|mp4|mp3|aac|wav|flac|ogg|opus)$/i;
const PLAYED_IN_PARTS = /\.(m4a|mp4)$/i;   // read a few seconds at a time (chunkedMixSource.js): downloaded whole, then served from the device
const SMALLEST_RANGE = 1048576;   // a shorter read is not worth a question about its version, unless the caller says which it is

/**
 * Makes `store.read` answer from the device where it can.
 * `place()` gives `{ fs, root }`; `onProgress(loaded, total, done, files)` counts the bytes and files of the downloads under way, all zero when there are none.
 * A short range (the index of a pack) adds its bytes but is not counted as a file.
 * Returns `{ idle() }`, which resolves once what was downloaded is written.
 * `store.fetchAhead(prefix, start)` has something else (the app, on iOS) download every file under `prefix` at once: `start({ dir, files })`
 * is given the files not kept here, each `{ name, path, version, size }`, to be written whole as `dir/name`, and resolves
 * `wait(name, onBytes)`, which resolves true once that file is there. A read of one of them meanwhile waits for it. The promise resolves once
 * every file has arrived or failed; `onProgress(loaded, total)` is told the bytes of those files as they arrive.
 */
export function withMediaCache(store, { place, limit = CACHE_LIMIT, onProgress = () => {} }) {
    const read = store.read.bind(store);
    const busy = new Map();   // key -> the read on its way
    const unwritten = new Map(); // key -> bytes still being written
    const arriving = new Map();  // key -> promise of a file being downloaded ahead
    let planning = Promise.resolve();   // which files those are is being worked out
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

    // makes room and records `key`, before its bytes are there: a file half written is still counted and in time removed
    async function record(at, key, size) {
        const all = await indexOf(at);
        await at.fs.mkdir(at.root, { recursive: true });
        delete all[key];
        let held = Object.values(all).reduce((n, e) => n + e.size, size);
        for (const [old, e] of Object.entries(all).sort((a, b) => a[1].used - b[1].used)) {
            if (held <= limit) break;
            try { await at.fs.remove(`${at.root}/${old}`); } catch { /* already gone */ }
            delete all[old];
            held -= e.size;
        }
        all[key] = { size, used: Date.now() };
        await saveIndex(at);
    }

    function keep(at, key, bytes) {
        if (bytes.length > limit) return;
        unwritten.set(key, bytes);
        inTurn(async () => {
            await record(at, key, bytes.length);
            await at.fs.writeFile(`${at.root}/${key}`, bytes);
        }).finally(() => unwritten.delete(key));
    }

    // `run(count)` is a download of `size` bytes, counted in what `onProgress` is told
    async function counted(size, file, run) {
        downloads++;
        total += size;
        files += file;
        report();
        let got = 0;
        try {
            return await run((n) => { got += n; loaded = Math.min(total, loaded + n); report(); });
        } finally {
            loaded += Math.max(0, size - got);
            done += file;
            if (!--downloads) { loaded = 0; total = 0; files = 0; done = 0; }
            report();
        }
    }

    const download = (path, options, size, onVersion) => counted(size, !options.range || size >= SMALLEST_RANGE ? 1 : 0,
        (count) => read(path, { ...options, onBytes: (n) => { count(n); options.onBytes?.(n); }, onVersion }));

    const keyOf = (path, version, start, end) => sha256(new TextEncoder().encode(`${path}\n${version}\n${start}\n${end}`));

    async function plan(prefix, start, onProgress) {
        const at = await place();
        const all = await indexOf(at);
        const entries = store.under?.(prefix) || await store.list(prefix);
        const wanted = [];
        let room = limit;   // more than the cache holds would push out its own start
        // the app fetches them in this order: the scores, which the song opens with, then the rest from the smallest
        const rank = (e) => (/\.(gp|gp3|gp4|gp5|gpx|pdf)$/i.test(e.path) ? 0 : 1);
        for (const { path, version, size } of [...entries].sort((a, b) => rank(a) - rank(b) || a.size - b.size)) {
            if (!CACHED.test(path) || !size || size > room) continue;
            const name = await keyOf(path, version, 0, size);
            if (all[name]?.size === size || unwritten.has(name) || arriving.has(name)) continue;
            room -= size;
            wanted.push({ name, path, version, size });
        }
        if (!wanted.length) return [];
        const incoming = `${at.root}/incoming`;
        const wait = await start({ dir: incoming, files: wanted });
        const bytesWanted = wanted.reduce((n, f) => n + f.size, 0);
        let arrived = 0;
        return wanted.map(({ name, size }) => {
            const work = counted(size, 1, async (count) => {
                let had = 0;
                if (!await wait(name, (got) => { if (got > had) { count(got - had); arrived += got - had; had = got; onProgress(arrived, bytesWanted); } })) {
                    console.warn(`[library] a download ahead did not arrive, after ${had} of ${size} bytes`);
                    return;
                }
                await inTurn(async () => {
                    await record(at, name, size);
                    await at.fs.rename(`${incoming}/${name}`, `${at.root}/${name}`);
                });
            }).catch((err) => console.warn('[library] a download did not arrive', err)).finally(() => arriving.delete(name));
            arriving.set(name, work);
            return work;
        });
    }

    async function cached(path, options) {
        let at, entry;
        try { at = await place(); } catch { return read(path, options); }
        entry = options.version ? options : store.known?.(path) || await store.stat(path);
        if (!entry) return read(path, options);   // the store says what is wrong
        const start = Math.min(options.range?.start ?? 0, entry.size);
        const end = Math.max(start, Math.min(options.range?.end ?? entry.size, entry.size));
        const key = await keyOf(path, entry.version, start, end);
        const whole = await keyOf(path, entry.version, 0, entry.size);
        // a pack's index is not worth waiting for the whole pack
        if (key === whole || end - start >= SMALLEST_RANGE) { await planning; await arriving.get(whole); }
        const running = busy.get(key);
        if (running) return (await running).slice();
        const work = (async () => {
            const hit = await kept(at, key, end - start);
            if (hit) { options.onBytes?.(hit.length); return hit; }
            if (key !== whole) {
                if (PLAYED_IN_PARTS.test(path) && entry.size <= limit && !(await isKept(at, whole, entry.size))) await cached(path, { version: entry.version, size: entry.size });
                // where the file cannot be read through a handle, the kept copy is read whole and cut
                const part = await keptRange(at, whole, start, end) || (await kept(at, whole, entry.size))?.slice(start, end);
                if (part) { options.onBytes?.(part.length); return part; }
            }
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

    const isKept = async (at, key, size) => unwritten.has(key) || (await indexOf(at))[key]?.size === size;

    // `end - start` bytes of the kept file `key`, read through a file handle; null when it is not kept
    async function keptRange(at, key, start, end) {
        if (unwritten.has(key)) return unwritten.get(key).slice(start, end);
        const entry = (await indexOf(at))[key];
        if (!entry) return null;
        let file;
        try {
            file = await at.fs.open(`${at.root}/${key}`, { read: true });
            await file.seek(start, 0);
            const out = new Uint8Array(end - start);
            for (let got = 0; got < out.length;) {
                const n = await file.read(got ? out.subarray(got) : out);
                if (!n) return null;   // cut off while it was written
                got += n;
            }
            entry.used = Date.now();
            inTurn(() => saveIndex(at));
            return out;
        } catch { return null; } finally { await file?.close(); }
    }

    store.read = async (path, options = {}) => {
        const { range } = options;
        const short = range && !options.version && !(range.end - (range.start ?? 0) >= SMALLEST_RANGE);
        return !CACHED.test(path) || short ? read(path, options) : cached(path, options);
    };
    store.fetchAhead = (prefix, start, onProgress = () => {}) => {
        const planned = plan(prefix, start, onProgress).catch((err) => console.warn('[library] could not download ahead', err));
        planning = Promise.all([planning, planned]);
        return planned.then((works) => Promise.all(works || [])).then(() => {});
    };
    return { idle: () => writing };
}
