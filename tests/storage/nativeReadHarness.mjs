// tests/storage/nativeReadHarness.mjs
// Runs library-read-cli over any JS FileStore (memory or fake IndexedDB) so Node tests exercise the real Rust
// reconcile + gather without keeping a duplicate JS library parser in src/.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createFolderLibrary } from '../../src/folderLibrary.js';
import { createIndexedDbStore } from '../../src/storage/indexedDbStore.js';
import { buildViewFromInputs } from '../../src/storage/songFolderMerge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CRATE = path.join(ROOT, 'build/tauri/library-read');
const CLI = path.join(CRATE, 'target/debug', process.platform === 'win32' ? 'library-read-cli.exe' : 'library-read-cli');

let built = false;
export function ensureCli() {
    if (built && fs.existsSync(CLI)) return CLI;
    // Cargo is asked every run, so a binary left from before a change to the Rust is rebuilt, not tested
    try {
        execFileSync('cargo', ['build', '--manifest-path', path.join(CRATE, 'Cargo.toml'), '--target-dir', path.join(CRATE, 'target'), '--bin', 'library-read-cli'], { stdio: 'inherit' });
    } catch (err) {
        if (err.code !== 'ENOENT' || !fs.existsSync(CLI)) throw err;
        console.warn('cargo not found: using the library-read-cli already built, which may be out of date');
    }
    built = true;
    return CLI;
}

const tempDirs = new Set();
process.on('exit', () => {
    for (const d of tempDirs) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
});

/** Mirrors `store` into `dir`, rewriting only files whose `version` changed so unchanged files keep their mtime/inode. */
export async function syncStoreToDir(store, dir, prevVersions = new Map()) {
    const entries = await store.list('');
    const live = new Map(entries.map((e) => [e.path, e]));
    for (const rel of prevVersions.keys()) {
        if (!live.has(rel)) {
            await fsp.rm(path.join(dir, rel), { force: true });
            prevVersions.delete(rel);
            let p = path.dirname(rel);
            while (p && p !== '.') {
                try { await fsp.rmdir(path.join(dir, p)); } catch { break; }
                p = path.dirname(p);
            }
        }
    }
    for (const e of entries) {
        const dst = path.join(dir, e.path);
        if (prevVersions.get(e.path) === e.version && fs.existsSync(dst)) continue;
        const prevMtime = fs.existsSync(dst) ? fs.statSync(dst).mtimeMs : null;
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        const bytes = await store.read(e.path);
        await fsp.writeFile(dst, bytes);
        if (prevMtime !== null && Math.trunc(fs.statSync(dst).mtimeMs) === Math.trunc(prevMtime)) {
            const next = new Date(prevMtime + 1000);
            await fsp.utimes(dst, next, next);
        }
        prevVersions.set(e.path, e.version);
    }
    return prevVersions;
}

/** A `nativeRead` implementation backed by `library-read-cli read` over `getStore()`. */
export function cliNativeRead(getStore, { onCall, dir: fixedDir } = {}) {
    const cli = ensureCli();
    const dir = fixedDir || fs.mkdtempSync(path.join(os.tmpdir(), 'mt-native-lib-'));
    tempDirs.add(dir);
    const versions = new Map();
    return async function nativeRead(_place, state, known, onEvent) {
        const store = getStore();
        await syncStoreToDir(store, dir, versions);
        const byPath = new Map((await store.list('')).map((e) => [e.path, e]));
        const aux = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-native-aux-'));
        try {
            const args = ['read', dir];
            if (state) {
                const sf = path.join(aux, 'state.json');
                await fsp.writeFile(sf, JSON.stringify(state));
                args.push('--state', sf);
            }
            if (known && Object.keys(known).length) {
                const kf = path.join(aux, 'known.json');
                await fsp.writeFile(kf, JSON.stringify(known));
                args.push('--known', kf);
            }
            const run = spawnSync(cli, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
            if (run.status !== 0) throw new Error(run.stderr || `library-read-cli exited ${run.status}`);
            const out = JSON.parse(run.stdout);
            for (const e of out.events) {
                if (e.type === 'reconciled' && e.result) {
                    for (const [p, t] of Object.entries(e.result.state?.table || {})) {
                        const se = byPath.get(p);
                        if (se) t.version = se.version;
                    }
                    for (const r of e.result.roots || []) {
                        for (const f of r.files || []) {
                            const se = byPath.get(f.path);
                            if (se) f.version = se.version;
                        }
                    }
                }
            }
            onCall?.({ state, known, events: out.events, finish: out.finish });
            for (const e of out.events) onEvent(e);
            return out.finish;
        } finally {
            fs.rmSync(aux, { recursive: true, force: true });
        }
    };
}

/** Drop-in `createFolderLibrary` for Node tests: wires `cliNativeRead` over the opened store. */
export function createTestFolderLibrary(opts = {}) {
    let activeStore = null;
    const baseCreateStore = opts.createStore || (() => createIndexedDbStore({ indexedDB: opts.indexedDB, IDBKeyRange: opts.IDBKeyRange }));
    const createStore = async () => {
        activeStore = await baseCreateStore();
        return activeStore;
    };
    const nativeRead = opts.nativeRead || cliNativeRead(() => activeStore, { onCall: opts.onNativeCall });
    return createFolderLibrary({ ...opts, createStore, nativeRead });
}

/** Runs Rust `reconcile` + `gather` over `store` and merges every root with `buildViewFromInputs`. */
export async function readStoreViews(store, { state = null } = {}) {
    const cli = ensureCli();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-native-views-'));
    tempDirs.add(dir);
    await syncStoreToDir(store, dir);
    const byPath = new Map((await store.list('')).map((e) => [e.path, e]));
    const args = ['read', dir];
    if (state) {
        const sf = path.join(dir, '.state.json');
        await fsp.writeFile(sf, JSON.stringify(state));
        args.push('--state', sf);
    }
    const run = spawnSync(cli, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (run.status !== 0) throw new Error(run.stderr || `library-read-cli exited ${run.status}`);
    const out = JSON.parse(run.stdout);
    let result = null;
    const inputsByPath = new Map();
    for (const e of out.events) {
        if (e.type === 'reconciled') result = e.result;
        else if (e.type === 'song' && e.inputs) inputsByPath.set(e.path, e.inputs);
    }
    if (result) {
        for (const [p, t] of Object.entries(result.state?.table || {})) {
            const se = byPath.get(p);
            if (se) t.version = se.version;
        }
        for (const r of result.roots || []) {
            for (const f of r.files || []) {
                const se = byPath.get(f.path);
                if (se) f.version = se.version;
            }
        }
        for (const u of result.unfiled || []) {
            const se = byPath.get(u.path);
            if (se) u.version = se.version;
        }
        result.state = { ...result.state, hashes: out.finish?.hashes || result.state?.hashes || {} };
    }
    const byPathRoot = new Map((result?.roots || []).map((r) => [r.path, r]));
    const booksOfAlbum = new Map();
    for (const b of result?.roots || []) {
        if (b.kind !== 'book') continue;
        const m = /^(.*)\/Books\/[^/]+$/.exec(b.path);
        if (m) (booksOfAlbum.get(m[1]) || booksOfAlbum.set(m[1], []).get(m[1])).push(b);
    }
    const views = {};
    for (const r of result?.roots || []) {
        if (r.hidden) continue;
        const inputs = inputsByPath.get(r.path) || (r.kind === 'both-markers' ? { songJson: null, packs: [], syncData: {}, tabSyncData: {}, stemsData: {}, bookDoc: null, book: null, albumBooks: [] } : null);
        if (!inputs) continue;
        const bookRoot = r.parentBook ? byPathRoot.get(r.parentBook) : null;
        const albumBookRoots = !r.parentBook && r.kind !== 'book' ? booksOfAlbum.get(r.path.slice(0, r.path.lastIndexOf('/'))) || [] : [];
        views[r.path] = buildViewFromInputs(r, inputs, { bookRoot, albumBookRoots });
    }
    return { result, views, inputsByPath, finish: out.finish };
}

const cliJson = (args) => {
    const run = spawnSync(ensureCli(), args, { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (run.status !== 0) throw (run.stderr || `library-read-cli exited ${run.status}`).trim();   // a command refuses with a string
    return JSON.parse(run.stdout);
};

/**
 * The app's side of an export for `run()` (src/songExport.js, bulkExport/bulkExportTree.js): its commands answered by the CLI, its file functions
 * and cache folder by node's. `source(place)` gives the CLI's source arguments for a place; `nowMs` pins the pack's time.
 */
export async function inExportApp(run, { source = (place) => [place.root], readFile } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-export-app-'));
    const file = (name, value) => { const p = path.join(tmp, name); fs.writeFileSync(p, JSON.stringify(value)); return p; };
    const invoke = async (command, args) => {
        const common = () => ['--views', file('views.json', args.views ?? [args.view]), '--played', file('played.json', args.playedBars ?? {})];
        if (command === 'bulk_export_bar_scores') {
            return cliJson(['bar-scores', ...source(args.place), '--views', file('views.json', args.views)]).map((s) => ({ sha256: s.sha256, data: Buffer.from(s.hex, 'hex').toString('base64') }));
        }
        if (command !== 'export_song_pack' && command !== 'bulk_export_packs') throw new Error(`no such command: ${command}`);
        const out = args.dir ?? path.join(tmp, 'out');
        await fsp.mkdir(out, { recursive: true });
        const one = command === 'export_song_pack';
        return cliJson([one ? 'export-song' : 'export', ...source(args.place), ...common(), '--out', out, '--now', String(args.nowMs), ...(one && !args.rig ? ['--no-rig'] : [])]);
    };
    const before = globalThis.window;
    globalThis.window = { __TAURI__: {
        core: { invoke, Channel: class {} },
        path: { appCacheDir: async () => path.join(tmp, 'cache') },
        fs: {
            mkdir: (p, o) => fsp.mkdir(p, o),
            writeFile: (p, data) => fsp.writeFile(p, data),
            readFile: readFile || (async (p) => new Uint8Array(await fsp.readFile(p))),
            remove: (p, o) => fsp.rm(p, o),
        },
    } };
    try {
        return await run({ cache: path.join(tmp, 'cache') });
    } finally {
        if (before === undefined) delete globalThis.window; else globalThis.window = before;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}
