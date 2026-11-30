// Run with: node --test tests/libraryLocation.test.mjs
// Where the folder library lives (libraryLocation.js) and moving it (storage/storeCopy.js): a browser keeps IndexedDB; the app uses its folder, except
// while a library is still in IndexedDB; a move copies and checks every file, switches, and only then clears the old place.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { copyStore, clearStore } from '../src/storage/storeCopy.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { nodeTauriFs } from './storage/fakes.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };

test('copyStore: every file copied and checked; a second run takes them as copied; a different file at a path stops it; clearStore empties the source', async () => {
    const a = await mem(), b = await mem();
    await a.write('X/Y/Z/z.gp', u8('score'));
    await a.write('X/Y/Z/song.json', u8('{}'));
    await a.write('_library/pins/p.json', u8('{"pin":1}'));
    const seen = [];
    const out = await copyStore(a, b, { onProgress: (p) => seen.push(p.done) });
    assert.deepEqual([out.ok, out.copied, out.already, out.total], [true, 3, 0, 3]);
    assert.deepEqual(seen, [1, 2, 3]);
    assert.equal(new TextDecoder().decode(await b.read('X/Y/Z/z.gp')), 'score');
    const again = await copyStore(a, b);
    assert.deepEqual([again.ok, again.copied, again.already], [true, 0, 3], 'a resumed copy writes nothing twice');
    await b.write('X/Y/Z/z.gp', u8('other'), {});
    const clash = await copyStore(a, b);
    assert.equal(clash.ok, false);
    assert.equal(clash.problem.path, 'X/Y/Z/z.gp');
    assert.equal((await a.list('')).length, 3, 'the source is never touched by a copy');
    assert.equal(await clearStore(a), 3);
    assert.equal((await a.list('')).length, 0);
    const stop = await copyStore(b, await mem(), { shouldStop: () => true });
    assert.deepEqual([stop.ok, stop.stopped], [false, true]);
});

test('copyStore moves every file in pieces: no whole-file read or write on either side, and the copy is checked', async () => {
    const a = await mem(), b = await mem();
    const big = new Uint8Array(10_000).map((_, i) => i % 251);
    await a.write('A/B/C/big.mpak', big);
    await a.write('A/B/C/song.json', u8('{}'));
    const wholeCalls = [];
    for (const [name, s] of [['from', a], ['to', b]]) {
        const read = s.read.bind(s), write = s.write.bind(s);
        s.read = (p, o) => { if (!o?.range) wholeCalls.push(`${name} read ${p}`); return read(p, o); };
        s.write = (p, d, o) => { wholeCalls.push(`${name} write ${p}`); return write(p, d, o); };
        const wc = s.writeChunks.bind(s), sizes = [];
        s.writeChunks = async (p, chunks, o) => wc(p, (async function* () { for await (const c of chunks) { sizes.push(c.length); yield c; } })(), o);
        s.pieceSizes = sizes;
    }
    const out = await copyStore(a, b, { chunkSize: 1024 });
    assert.deepEqual([out.ok, out.copied, out.bytes], [true, 2, 10_002]);
    assert.deepEqual(wholeCalls, [], 'nothing is read or written whole');
    assert.ok(Math.max(...b.pieceSizes) <= 1024, 'each piece is at most one chunk');
    assert.deepEqual(new Uint8Array(await b.read('A/B/C/big.mpak')), big);
    const again = await copyStore(a, b, { chunkSize: 1024 });
    assert.deepEqual([again.ok, again.copied, again.already], [true, 0, 2], 'a resumed copy checks in pieces too');
});

// The app's library_folder_list (library_folder.rs): every file under root/prefix with its size, mtime (ms) and inode; hidden names, links and .part skipped
async function listLikeTheApp(root, prefix) {
    const out = [];
    const walk = async (abs, rel) => {
        let entries;
        try { entries = await fsp.readdir(abs, { withFileTypes: true }); } catch (err) { if (err.code === 'ENOENT') return; throw err; }
        for (const e of entries) {
            if (e.name.startsWith('.')) continue;
            const child = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) await walk(path.join(abs, e.name), child);
            else if (e.isFile() && !e.name.endsWith('.part')) { const st = await fsp.stat(path.join(abs, e.name)); out.push({ path: child, size: st.size, mtime: st.mtime.getTime(), ino: st.ino }); }
        }
    };
    await walk(prefix ? path.join(root, prefix) : root, prefix || '');
    return out;
}

async function withApp(fn) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-libloc-'));
    const ls = new Map();
    globalThis.localStorage = { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) };
    const calls = [];
    globalThis.window = { __TAURI__: { fs: nodeTauriFs, core: { invoke: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === 'library_folder_list') return listLikeTheApp(args.root, args.prefix);
        const root = args.chosen || path.join(dir, 'Music', 'MajesticTab'); await fsp.mkdir(root, { recursive: true }); return root;
    } } } };
    try { await fn({ dir, ls, calls }); } finally { delete globalThis.window; delete globalThis.localStorage; await fsp.rm(dir, { recursive: true, force: true }); }
}

test('the app: an empty IndexedDB means the library starts in its folder; a library still in IndexedDB stays there until it is moved; the move switches and clears', async () => {
    const loc = await import('../src/libraryLocation.js');
    await withApp(async ({ dir, ls }) => {
        const fake = createFakeIndexedDb();
        const s1 = await loc.libraryStoreForThisDevice(fake);
        assert.equal(s1.libraryPlace.kind, 'folder');
        assert.equal(s1.libraryPlace.root, path.join(dir, 'Music', 'MajesticTab'));
        assert.equal(ls.get(loc.LIBRARY_PLACE_KEY), 'folder');
    });
    await withApp(async ({ dir, ls }) => {
        const fake = createFakeIndexedDb();
        const { createIndexedDbStore } = await import('../src/storage/indexedDbStore.js');
        const old = createIndexedDbStore(fake); await old.open({ create: true });
        await old.write('Band/Album/Song/song.gp', u8('gp'));
        await old.write('Band/Album/Song/song.json', u8('{"format":"majestictab_song","version":1,"tabs":{}}'));
        const s = await loc.libraryStoreForThisDevice(fake);
        assert.equal(s.libraryPlace.kind, 'app-storage', 'the library already there stays in use');
        assert.equal(ls.get(loc.LIBRARY_PLACE_KEY), undefined);
        // the library's records in the old place's cache (the conversion manifest, a sync baseline) and that place's own reconcile state
        const { createCacheTable, FOLDER_LIBRARY_CACHE_DB } = await import('../src/folderLibrary.js');
        const oldCache = createCacheTable({ indexedDB: fake.indexedDB, name: FOLDER_LIBRARY_CACHE_DB });
        await oldCache.putKv('conversion:manifest', { state: 'done', source: 'live' });
        await oldCache.putKv('tree-sync:s3|bucket', { files: { 'a': 1 } });
        await oldCache.putKv('token', 'old-place-token');
        oldCache.close();
        const moved = await loc.moveLibrary({ from: s, deps: fake });
        assert.equal(moved.ok, true, JSON.stringify(moved));
        assert.equal(moved.copied, 2);
        assert.equal(moved.cleared, 2, 'the old copy is cleared after the checked copy');
        assert.equal(await fsp.readFile(path.join(dir, 'Music', 'MajesticTab', 'Band', 'Album', 'Song', 'song.gp'), 'utf8'), 'gp', 'a real file in the folder');
        assert.equal(ls.get(loc.LIBRARY_PLACE_KEY), 'folder');
        const newCache = createCacheTable({ indexedDB: fake.indexedDB, name: `majestictab_library_cache:${path.join(dir, 'Music', 'MajesticTab')}` });
        assert.deepEqual(await newCache.getKv('conversion:manifest'), { state: 'done', source: 'live' }, 'the conversion record moves with the library');
        assert.deepEqual(await newCache.getKv('tree-sync:s3|bucket'), { files: { a: 1 } }, 'so do the sync baselines');
        assert.equal(await newCache.getKv('token'), null, 'the old place\'s own reconcile state is not carried');
        newCache.close();
        const next = await loc.libraryStoreForThisDevice(fake);
        assert.equal(next.libraryPlace.kind, 'folder');
        assert.deepEqual((await next.list('')).map((e) => e.path).sort(), ['Band/Album/Song/song.gp', 'Band/Album/Song/song.json']);
        // the desktop folder changes: the same copy, then the old folder is cleared and the new one remembered
        const other = path.join(dir, 'Elsewhere');
        // the sync records name each file by its version here; a cloud-only file is in the baseline only
        const gpVersion = (await next.stat('Band/Album/Song/song.gp')).version;
        const musicCache = createCacheTable({ indexedDB: fake.indexedDB, name: `majestictab_library_cache:${path.join(dir, 'Music', 'MajesticTab')}` });
        await musicCache.putKv('treeSync:s3|bucket', { at: 1, files: { 'Band/Album/Song/song.gp': { l: gpVersion, r: 'r1', size: 2 }, 'Band/Album/Song/take.wav': { l: 'cloud-only', r: 'r2', size: 9 }, 'Band/Album/Song/gone.gp': { l: 'removed-here', r: 'r3' } } });
        await musicCache.putKv('scoreHash:Band/Album/Song/song.gp', { l: gpVersion, r: 'r1', sha256: 'abc' });
        await musicCache.putKv('scoreHash:Band/Album/Song/other.gp', { l: 'stale', r: 'r9', sha256: 'def' });
        await musicCache.putKv('hashes', { [`Band/Album/Song/song.gp\u00002\u0000${gpVersion}`]: 'sha-gp', 'Gone/x.gp\u00001\u0000v': 'sha-x' });
        musicCache.close();
        await new Promise((r) => setTimeout(r, 20));   // a later mtime for the copy, so its version differs
        await fsp.writeFile(path.join(dir, 'Music', 'MajesticTab', 'Band', 'Album', '.DS_Store'), 'finder');   // what Finder leaves in a folder it showed
        const change = await loc.moveLibrary({ from: next, toFolder: other, deps: fake });
        assert.equal(change.ok, true, JSON.stringify(change));
        const movedVersion = (await loc.folderLibraryStore(other).stat('Band/Album/Song/song.gp')).version;
        assert.notEqual(movedVersion, gpVersion, 'the copy has a version of its own');
        const carried = createCacheTable({ indexedDB: fake.indexedDB, name: `majestictab_library_cache:${other}` });
        const base = await carried.getKv('treeSync:s3|bucket');
        assert.equal(base.files['Band/Album/Song/song.gp'].l, movedVersion, 'the moved file is recorded by its new version, so the next sync sends nothing');
        assert.equal(base.files['Band/Album/Song/take.wav'].l, 'cloud-only', 'a cloud-only file stays cloud-only');
        assert.equal(base.files['Band/Album/Song/gone.gp'].l, 'removed-here');
        assert.equal((await carried.getKv('scoreHash:Band/Album/Song/song.gp')).l, movedVersion);
        assert.equal((await carried.getKv('scoreHash:Band/Album/Song/other.gp')).l, 'stale', 'a record of a file that did not move is left alone');
        assert.deepEqual(await carried.getKv('movedHashes'), { [`Band/Album/Song/song.gp\u00002\u0000${movedVersion}`]: 'sha-gp' }, 'the score hashes go along under the copy\'s version');
        assert.equal(await carried.getKv('hashes'), null, 'the new place\'s own reconcile state starts empty');
        carried.close();
        assert.equal(ls.get(loc.LIBRARY_FOLDER_KEY), other);
        const otherCache = createCacheTable({ indexedDB: fake.indexedDB, name: `majestictab_library_cache:${other}` });
        assert.deepEqual(await otherCache.getKv('conversion:manifest'), { state: 'done', source: 'live' }, 'a folder change carries them again');
        otherCache.close();
        assert.equal(await fsp.readFile(path.join(other, 'Band', 'Album', 'Song', 'song.gp'), 'utf8'), 'gp');
        assert.equal((await next.list('')).length, 0);
        await assert.rejects(fsp.stat(path.join(dir, 'Music', 'MajesticTab')), 'the old folder is gone, Finder\'s leftovers with it');
    });
});

test('a browser keeps IndexedDB', async () => {
    const loc = await import('../src/libraryLocation.js');
    const s = await loc.libraryStoreForThisDevice(createFakeIndexedDb());
    assert.equal(s.libraryPlace.kind, 'app-storage');
});

test('a browser is asked to keep its storage; the answer is reported and nothing throws', async () => {
    const loc = await import('../src/libraryLocation.js');
    const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const set = (v) => Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true });
    try {
        let asked = 0;
        set({ storage: { persisted: async () => false, persist: async () => { asked++; return true; } } });
        assert.equal(await loc.keepBrowserStorage(), true); assert.equal(asked, 1);
        set({ storage: { persisted: async () => true, persist: async () => { asked++; return true; } } });
        assert.equal(await loc.keepBrowserStorage(), true); assert.equal(asked, 1, 'not asked again when already kept');
        set({ storage: { persist: async () => { throw new Error('no'); } } });
        assert.equal(await loc.keepBrowserStorage(), null);
        set({});
        assert.equal(await loc.keepBrowserStorage(), null);
    } finally { if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator; }
});
