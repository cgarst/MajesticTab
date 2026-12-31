// The cache of tabs and audio read from a library server, over the pretend Drive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeServer, KEY, URL_ } from './storage/fakeAppsScript.mjs';
import { createServerStore } from './storage/nativeServerHarness.mjs';
import { withMediaCache } from '../src/storage/mediaCache.js';

const MB = 1048576;
const bytesOf = (n, seed) => new Uint8Array(n).map((_, i) => (i + seed) % 251);

function memoryFs() {
    const files = new Map();
    const get = (p) => { if (!files.has(p)) throw new Error('no file'); return files.get(p); };
    return {
        files,
        mkdir: async () => {},
        readFile: async (p) => get(p).slice(),
        readTextFile: async (p) => get(p),
        writeFile: async (p, b) => { files.set(p, b.slice()); },
        writeTextFile: async (p, t) => { files.set(p, t); },
        remove: async (p) => { get(p); files.delete(p); },
    };
}

async function setup({ limit, fs = memoryFs() } = {}) {
    const server = createFakeServer({ limits: { readBytes: 256 * 1024, writeBytes: 512 * 1024, partBytes: 256 * 1024, parallelReads: 3 } });
    let reads = 0, running = 0, most = 0;
    const fetch = async (url, options) => {
        const isRead = url === URL_ && JSON.parse(options.body).op === 'read';
        if (isRead) { reads++; most = Math.max(most, ++running); await new Promise((r) => setTimeout(r, 2)); }
        try { return await server.fetch(url, options); } finally { if (isRead) running--; }
    };
    const open = async () => {
        const store = createServerStore({ key: KEY, fetch });
        await store.open({ create: true });
        const progress = [];
        const cache = withMediaCache(store, { place: async () => ({ fs, root: '/media' }), limit, onProgress: (...p) => progress.push(p) });
        return { store, cache, progress };
    };
    return { server, fs, open, reads: () => reads, most: () => most, ...await open() };
}

test('media cache: files read together share the limit on requests, and are downloaded once', async () => {
    const t = await setup();
    const paths = ['A/1.m4a', 'A/2.m4a', 'A/3.m4a'];
    for (const [i, p] of paths.entries()) await t.store.write(p, bytesOf(MB, i));
    const got = await Promise.all([...paths, paths[0]].map((p) => t.store.read(p)));
    assert.deepEqual(got[1], bytesOf(MB, 1));
    assert.deepEqual(got[3], got[0]);
    assert.equal(t.most(), 3);
    assert.equal(t.reads(), 12, 'four pieces of each file, the repeated one once');
    assert.deepEqual(t.progress.at(-1), [0, 0, 0, 0]);
    await t.store.read(paths[2]);
    assert.equal(t.reads(), 12, 'not asked for again while the copy is being written');
    await t.cache.idle();
    const again = await t.open();
    for (const [i, p] of paths.entries()) assert.deepEqual(await again.store.read(p), bytesOf(MB, i));
    assert.equal(t.reads(), 12);
});

test('media cache: a changed file is read again, text files always are', async () => {
    const t = await setup();
    await t.store.write('a.gp', bytesOf(100, 1));
    await t.store.write('a.txt', bytesOf(100, 1));
    await t.store.read('a.gp');
    await t.cache.idle();
    await t.store.write('a.gp', bytesOf(100, 2));
    assert.deepEqual(await t.store.read('a.gp'), bytesOf(100, 2));
    const before = t.reads();
    await t.store.read('a.txt');
    await t.store.read('a.txt');
    assert.equal(t.reads(), before + 2);
    await assert.rejects(() => t.store.read('gone.gp'), { name: 'NotFoundError' });
});

test('media cache: the oldest used goes first, and a lost or cut off copy is downloaded again', async () => {
    const t = await setup({ limit: 250 });
    for (const n of [1, 2, 3]) await t.store.write(`${n}.gp`, bytesOf(100, n));
    for (const n of [1, 2]) { await t.store.read(`${n}.gp`); await t.cache.idle(); }
    await new Promise((r) => setTimeout(r, 5));
    await t.store.read('1.gp');
    await t.store.read('3.gp');
    await t.cache.idle();
    const copies = () => [...t.fs.files.keys()].filter((p) => !p.endsWith('index.json'));
    assert.equal(copies().length, 2);
    let before = t.reads();
    await t.store.read('1.gp');
    assert.equal(t.reads(), before);
    for (const p of copies()) t.fs.files.set(p, new Uint8Array(3));
    assert.deepEqual(await t.store.read('1.gp'), bytesOf(100, 1));
    assert.equal(t.reads(), before + 1);
});

test('media cache: the files under way are counted, and a short range is not one', async () => {
    const t = await setup();
    await t.store.write('a.m4a', bytesOf(MB, 1));
    await t.store.write('b.m4a', bytesOf(MB, 2));
    await t.store.write('c.mpak', bytesOf(2 * MB, 3));
    t.progress.length = 0;
    await Promise.all(['a.m4a', 'b.m4a'].map((p) => t.store.read(p)));
    assert.equal(Math.max(...t.progress.map((p) => p[3])), 2);
    assert.ok(t.progress.some(([, , done, files]) => done === 1 && files === 2));
    assert.deepEqual(t.progress.at(-1), [0, 0, 0, 0]);
    t.progress.length = 0;
    await t.store.read('c.mpak', { range: { start: 0, end: 100 }, version: (await t.store.stat('c.mpak')).version, size: 2 * MB });
    assert.ok(t.progress.every((p) => p[3] === 0));
});

test('media cache: files fetched ahead by something else are waited for, taken over and not asked for again', async () => {
    const t = await setup();
    t.fs.rename = async (from, to) => { t.fs.files.set(to, await t.fs.readFile(from)); t.fs.files.delete(from); };
    await t.store.write('A/1.m4a', bytesOf(MB, 1));
    await t.store.write('A/2.mpak', bytesOf(2 * MB, 2));
    await t.store.write('A/3.m4a', bytesOf(MB, 3));
    let asked, arrive;
    const gate = new Promise((r) => { arrive = r; });
    const seen = [];
    const planned = t.store.fetchAhead('A/', async ({ dir, files }) => {
        asked = files;
        return async (name, onBytes) => {
            await gate;
            const file = files.find((f) => f.name === name);
            if (file.path === 'A/3.m4a') return false;   // could not be had: the page reads it itself
            await t.fs.writeFile(`${dir}/${name}`, bytesOf(file.size, file.path === 'A/1.m4a' ? 1 : 2));
            onBytes(file.size);
            return true;
        };
    }, (loaded, total) => seen.push([loaded, total]));
    const whole = t.store.read('A/1.m4a');   // asked for before the list is made
    while (!asked) await new Promise((r) => setTimeout(r, 2));
    assert.deepEqual(asked.map((f) => f.path).sort(), ['A/1.m4a', 'A/2.mpak', 'A/3.m4a']);
    const failed = t.store.read('A/3.m4a');
    const range = t.store.read('A/2.mpak', { range: { start: 0, end: MB } });
    arrive();
    assert.deepEqual(await whole, bytesOf(MB, 1));
    assert.deepEqual(await range, bytesOf(2 * MB, 2).slice(0, MB));
    assert.equal(t.reads(), 0, 'nothing was downloaded by the page');
    assert.deepEqual(await failed, bytesOf(MB, 3));
    assert.equal(t.reads(), 4);
    await planned;
    assert.deepEqual(seen.at(-1), [3 * MB, 4 * MB], 'the bytes that arrived, of those asked for');
    await t.cache.idle();
    assert.deepEqual(t.progress.at(-1), [0, 0, 0, 0]);
    let again = null;
    await t.store.fetchAhead('A/', async ({ files }) => { again = files; return async () => false; });
    assert.equal(again, null, 'all are kept, so nothing is asked for');
});

test('media cache: audio played in parts is downloaded once and read from the kept file a stretch at a time', async () => {
    const fs = memoryFs();
    let wholeReads = 0, opened = 0;
    const readFile = fs.readFile;
    fs.readFile = async (p) => { wholeReads++; return readFile(p); };
    fs.open = async (p) => {
        const data = await readFile(p);
        let at = 0;
        opened++;
        return {
            seek: async (to) => { at = to; },
            read: async (buf) => { const part = data.subarray(at, at + Math.min(buf.length, 1000)); buf.set(part); at += part.length; return part.length || null; },
            close: async () => {},
        };
    };
    const t = await setup({ fs });
    await t.store.write('A/1.m4a', bytesOf(MB, 1));
    const { version } = await t.store.stat('A/1.m4a');
    const part = (start, end) => t.store.read('A/1.m4a', { range: { start, end }, version, size: MB });
    assert.deepEqual(await part(10, 5000), bytesOf(MB, 1).slice(10, 5000));
    await t.cache.idle();
    assert.deepEqual(await part(MB - 4000, MB), bytesOf(MB, 1).slice(MB - 4000));
    assert.equal(t.reads(), 4, 'the file once, in its four pieces');
    assert.ok(opened > 0);
    assert.equal(wholeReads, 0, 'the kept copy is never read whole');
});
