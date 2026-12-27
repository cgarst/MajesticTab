// storage/cloudMirror.js
// The library reader (library-read, native or WebAssembly) reads files on the device. For a library on a server, this keeps
// a local copy of what the reader opens, which is the JSON files, and hands the reader the server's file list. Tabs and
// audio are not copied: they are read from the server when a song is opened.
//
// The reader normally takes scores' hashes and packs' contents from song.json's index. For a file the index does not
// cover, the copy holds a stand-in: the score itself, or a pack of only the manifest and sync files.
import { openMpak, zipParts, concatParts } from '../mpak/core/index.js';
import { storeSource } from './packStore.js';
import { pool } from './contract.js';

const WRITES_AT_ONCE = 8;
const RECORD_EVERY = 3000;   // ms between saves of what has arrived, so a read that is cut off carries on
const BULK = 100;   // more JSON files than this to fetch: ask for them all in one reply
const SCORE = /\.(gp|gp3|gp4|gp5|gpx|pdf)$/i;
const PACK = /\.mpak$/i;
const enc = new TextEncoder();
const dirOf = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));

/** A pack holding only what the reader reads of a pack. */
async function skeletonPack(source) {
    const opened = await openMpak(source);
    const names = ['manifest.json', ...(opened.manifest?.recordings || []).flatMap((r) => [r, ...(r?.stems || [])].flatMap((x) => Object.values(x?.sync || {})))];
    const files = [{ name: 'manifest.json', data: enc.encode(JSON.stringify(opened.manifest)) }];
    for (const name of new Set(names.slice(1))) {
        try { files.push({ name, data: await opened.file(name) }); } catch { /* the reader reports it */ }
    }
    return concatParts((await zipParts(files, { unchecked: true })).parts);
}

// The scores and packs the song.json files do not index, so the reader has to open something for them
function unindexed(files, docs) {
    const out = [];
    for (const f of files) {
        const pack = PACK.test(f.path);
        if (!pack && !SCORE.test(f.path)) continue;
        let dir = dirOf(f.path), doc = null;
        while (dir && !(doc = docs.get(dir))) dir = dirOf(dir);
        const rel = doc ? f.path.slice(dir.length + 1) : '';
        const index = doc?.index;
        const known = pack ? (index?.packSummaries || index?.packs)?.[rel] : index?.scores?.[rel];
        if (known?.size !== f.size) out.push(f);
    }
    return out;
}

/**
 * Brings the local copy at `root` up to date and returns the place the reader takes: { kind: 'mirror', root, listing }.
 * `fs` is the app's file functions (readTextFile, writeFile, writeTextFile, mkdir).
 * `onProgress(done, total, unit)` counts the JSON files being fetched ('files'), then the bytes of what else is needed ('bytes').
 */
export async function prepareMirror({ store, fs, root, onProgress = () => {} }) {
    const listing = await store.list();
    const files = `${root}/files`;
    const record = `${root}/versions.json`;
    let have = {};
    try { have = JSON.parse(await fs.readTextFile(record)); } catch { /* the first read */ }
    const made = new Set();
    let done = 0, total = 0;
    let saved = Date.now(), saving = null;
    const save = () => fs.writeTextFile(record, JSON.stringify(have));
    const put = async (entry, bytes) => {
        const dir = dirOf(`${files}/${entry.path}`);
        if (!made.has(dir)) { await fs.mkdir(dir, { recursive: true }); made.add(dir); }
        await fs.writeFile(`${files}/${entry.path}`, bytes);
        have[entry.path] = entry.version;
        if (!saving && Date.now() - saved >= RECORD_EVERY) {
            saving = save().finally(() => { saved = Date.now(); saving = null; });
            await saving;
        }
    };
    const putJson = async (entry, bytes) => { await put(entry, bytes); onProgress(++done, total, 'files'); };
    await fs.mkdir(files, { recursive: true });
    const stale = (entries) => entries.filter((f) => have[f.path] !== f.version);

    try {
        const json = listing.filter((f) => f.path.endsWith('.json'));
        let wanted = stale(json);
        total = wanted.length;
        if (total) onProgress(0, total, 'files');
        if (wanted.length > BULK) {
            const byPath = new Map(wanted.map((f) => [f.path, f]));
            const items = (await store.details()) || [];
            await pool(items.filter((i) => byPath.get(i.path)?.version === i.version), WRITES_AT_ONCE, (i) => putJson(byPath.get(i.path), enc.encode(i.text)));
            wanted = stale(json);
        }
        if (wanted.length) {
            const byPath = new Map(wanted.map((f) => [f.path, f]));
            await store.readMany(wanted.map((f) => f.path), (path, bytes) => putJson(byPath.get(path), bytes));
        }

        const docs = new Map();
        for (const f of json) {
            if (!/(^|\/)song\.json$/.test(f.path)) continue;
            try { docs.set(dirOf(f.path), JSON.parse(await fs.readTextFile(`${files}/${f.path}`))); } catch { /* the reader reports it */ }
        }
        // these can be large, so they are counted in bytes
        const others = stale(unindexed(listing, docs));
        const size = others.reduce((n, f) => n + f.size, 0);
        let got = 0, before = 0;
        const bytes = (n) => { got = Math.min(before + n, size); onProgress(got, size, 'bytes'); };
        if (others.length) bytes(0);
        for (const f of others) {
            let read = 0;
            try {
                await put(f, PACK.test(f.path)
                    ? await skeletonPack(storeSource(store, f.path, f.size))
                    : await store.read(f.path, { onBytes: (n) => bytes(read += n) }));
            } catch (err) { console.warn(`[library] ${f.path} could not be fetched`, err); }
            before += f.size;
            bytes(0);
        }
    } finally {
        await saving;
        await save();   // what arrived is not fetched again
    }
    return { kind: 'mirror', root: files, listing: listing.map((f) => ({ path: f.path, size: f.size, version: f.version, modifiedTime: f.modifiedTime })) };
}
