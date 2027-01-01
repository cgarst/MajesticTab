// storage/cloudMirror.js
// The library reader (library-read) reads files on the device. For a library on a server, this keeps
// a local copy of what the reader opens, which is the JSON files, and hands the reader the server's file list. Tabs and
// audio are not copied: they are read from the server when a song is opened.
//
// A server whose versions are SHA-256 fingerprints spares the reader the scores: the file list carries them as `sha256`.
// The reader normally takes scores' hashes and packs' contents from song.json's index. For a file the index does not
// cover, the copy holds a stand-in: the score itself, or a pack of only the manifest and sync files.
import { openPackIndex, zipParts, concatParts } from '../mpak/pack.js';
import { sha256 } from '../utils/sha256.js';
import { updateBookJson, putBookIndex, unindexedPdfs } from './bookJson.js';
import { storeSource } from './packStore.js';
import { pool } from './contract.js';

const WRITES_AT_ONCE = 8;
const RECORD_EVERY = 3000;   // ms between saves of what has arrived, so a read that is cut off carries on
const BULK = 100;   // more JSON files than this to fetch: ask for them all in one reply
const SCORE = /\.(gp|gp3|gp4|gp5|gpx|pdf)$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const PACK = /\.mpak$/i;
const enc = new TextEncoder();
const dirOf = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));

/** A pack holding only what the reader reads of a pack. */
async function skeletonPack(source) {
    const opened = await openPackIndex(source);
    const names = ['manifest.json', ...(opened.manifest?.recordings || []).flatMap((r) => [r, ...(r?.stems || [])].flatMap((x) => Object.values(x?.sync || {})))];
    const files = [{ name: 'manifest.json', data: enc.encode(JSON.stringify(opened.manifest)) }];
    for (const name of new Set(names.slice(1))) {
        try { files.push({ name, data: await opened.file(name) }); } catch { /* the reader reports it */ }
    }
    return concatParts((await zipParts(files, { unchecked: true })).parts);
}

// The scores and packs the song.json and book.json files do not index, so the reader has to open something for them. A file found in the
// index is noted in `indexed` (path to version), so later reads do not open song.json files to ask again.
async function unindexed(candidates, readDoc, indexed) {
    const docs = new Map();
    const docAt = async (dir) => {
        if (!docs.has(dir)) docs.set(dir, await readDoc(dir));
        return docs.get(dir);
    };
    const out = [];
    for (const f of candidates) {
        const pack = PACK.test(f.path);
        let dir = dirOf(f.path), doc = null;
        while (dir && !(doc = await docAt(dir))) dir = dirOf(dir);
        const rel = doc ? f.path.slice(dir.length + 1) : '';
        const index = doc?.index;
        const known = pack ? (index?.packSummaries || index?.packs)?.[rel] : index?.scores?.[rel];
        if (known?.size !== f.size) out.push(f);
        else indexed[f.path] = f.version;
    }
    return out;
}

const listed = (f) => ({ path: f.path, size: f.size, version: f.version, modifiedTime: f.modifiedTime, ...(f.sha256 ? { sha256: f.sha256 } : {}) });
const mirrorAt = (root, listing) => ({ kind: 'mirror', root: `${root}/files`, listing });

/** The copy as the last whole read left it, without asking the server: the place the reader takes, or null before there is one. */
export async function savedMirror({ fs, root }) {
    try { return mirrorAt(root, JSON.parse(await fs.readTextFile(`${root}/listing.json`))); } catch { return null; }
}

/** The copy read as a store, for library records (pins) that would otherwise be a request each. Null before there is a copy. */
export async function savedCopy({ fs, root }) {
    const place = await savedMirror({ fs, root });
    return place && {
        list: async (prefix = '') => place.listing.filter((f) => f.path.startsWith(prefix)),
        read: async (path) => enc.encode(await fs.readTextFile(`${place.root}/${path}`)),
    };
}

/**
 * Brings the local copy at `root` up to date and returns the place the reader takes: { kind: 'mirror', root, listing }.
 * `fs` is the app's file functions (readTextFile, writeFile, writeTextFile, mkdir).
 * `onProgress(done, total, unit)` counts the JSON files being fetched ('files'), then the bytes of what else is needed ('bytes').
 */
export async function prepareMirror({ store, fs, root, onProgress = () => {} }) {
    let listing = await store.list();
    if (await store.sha256Versions?.()) listing = listing.map((f) => (SHA256.test(f.version) ? { ...f, sha256: f.version } : f));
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
    const localJson = async (path) => { try { return JSON.parse(await fs.readTextFile(`${files}/${path}`)); } catch { return null; } };   // the reader reports a bad one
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

        let indexed = {};
        try { indexed = JSON.parse(await fs.readTextFile(`${root}/indexed.json`)); } catch { /* none yet */ }
        const candidates = stale(listing.filter((f) => PACK.test(f.path) || (SCORE.test(f.path) && !f.sha256))).filter((f) => indexed[f.path] !== f.version);
        // these can be large, so they are counted in bytes
        const others = await unindexed(candidates, async (dir) => {
            return (await localJson(`${dir}/song.json`)) || localJson(`${dir}/book.json`);
        }, indexed);
        if (candidates.length) await fs.writeTextFile(`${root}/indexed.json`, JSON.stringify(indexed));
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

        // Migration: a book whose book.json records no fingerprint of its PDF gets one, taken from the server or worked out from
        // this device's copy, and written to the server so that no device has to download the book again to learn it
        for (const f of json) {
            if (!/\/book\.json$/.test(f.path)) continue;
            const dir = dirOf(f.path), doc = await localJson(f.path);
            if (doc?.format !== 'majestictab_book') continue;
            const pdfs = listing.filter((x) => dirOf(x.path) === dir && /\.pdf$/i.test(x.path)).map((x) => ({ ...x, rel: x.path.slice(dir.length + 1) }));
            const missing = unindexedPdfs(doc, pdfs).filter((p) => p.sha256 || have[p.path] === p.version);
            if (!missing.length) continue;
            try {
                const entries = [];
                for (const p of missing) entries.push({ rel: p.rel, size: p.size, sha256: p.sha256 || await sha256(await fs.readFile(`${files}/${p.path}`)) });
                await updateBookJson(store, dir, (draft) => putBookIndex(draft, entries));
            } catch (err) { console.warn(`[library] the fingerprint of the book in ${dir} was not saved`, err); }
        }
    } finally {
        await saving;
        await save();   // what arrived is not fetched again
    }
    const now = listing.map(listed);
    await fs.writeTextFile(`${root}/listing.json`, JSON.stringify(now));
    return mirrorAt(root, now);
}
