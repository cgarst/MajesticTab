// The cloud library: the Google Drive server over a pretend Drive, reached through the app's client store.
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { runConformance } from './storage/conformance.mjs';
import { createFakeServer, KEY, URL_ } from './storage/fakeAppsScript.mjs';
import { createServerStore } from './storage/nativeServerHarness.mjs';
import { ConflictError, BadPathError } from '../src/storage/contract.js';
import { withMediaCache } from '../src/storage/mediaCache.js';
import { storeSource } from '../src/storage/packStore.js';
import { openMpak, zipParts, concatParts } from '../src/mpak/pack.js';
import { sha256 } from '../src/utils/sha256.js';

// small limits, so that reads come in pieces, large writes are uploads and listings have pages
const SMALL = { readBytes: 256 * 1024, writeBytes: 512 * 1024, partBytes: 256 * 1024, pageFiles: 3 };
const setup = async (options) => {
    const server = createFakeServer({ limits: SMALL, ...options });
    const store = createServerStore({ key: KEY, fetch: server.fetch });
    await store.open({ create: true });
    return { server, store };
};
const u8 = (s) => new TextEncoder().encode(s);
const paths = (list) => list.map((e) => e.path).sort();

runConformance('cloud library', async () => (await setup()).store);

test('cloud library: a wrong key, version or operation is refused and nothing is read', async () => {
    const { server } = await setup();
    assert.equal(server.post({ v: 1, key: 'x', op: 'list' }).error.code, 'unauthorized');
    assert.equal(server.post({ v: 1, op: 'list' }).error.code, 'unauthorized');
    assert.equal(server.post({ v: 2, key: KEY, op: 'list' }).error.code, 'unsupported');
    assert.equal(server.post({ v: 1, key: KEY, op: 'constructor2' }).error.code, 'unsupported');
    assert.equal(server.post('not json').error.code, 'bad_request');
    const wrong = createServerStore({ key: 'x', fetch: server.fetch });
    await assert.rejects(() => wrong.open(), /did not accept the key/);
});

test('cloud library: a read-only server takes reads and refuses every change', async () => {
    const changes = ['write', 'uploadBegin', 'uploadPart', 'uploadCommit', 'uploadAbort', 'delete', 'move', 'copy'];
    const cases = [
        // mode, key sent, may read, may change
        ['off', KEY, true, true], ['off', '', false, false],
        ['without_key', KEY, true, true], ['without_key', '', true, false], ['without_key', undefined, true, false], ['without_key', 'x', false, false],
        ['always', KEY, true, false], ['always', '', false, false],
    ];
    for (const [readOnly, key, reads, writes] of cases) {
        const { post, live } = createFakeServer({ readOnly });
        const about = `${readOnly} with ${key === KEY ? 'the key' : JSON.stringify(key)}`;
        const hello = post({ v: 1, key, op: 'hello' });
        assert.equal(hello.ok, reads, about);
        if (!reads) { assert.equal(hello.error.code, 'unauthorized', about); continue; }
        assert.equal(hello.capabilities.write, writes, about);
        assert.equal(post({ v: 1, key, op: 'list' }).ok, true, about);
        if (writes) continue;
        const before = live().length;
        for (const op of changes) assert.equal(post({ v: 1, key, op, path: 'a.txt', from: 'a.txt', to: 'b.txt', data: '', size: 1 }).error.code, 'read_only', `${op}, ${about}`);
        assert.equal(live().length, before, about);
    }
    assert.equal(createFakeServer({ readOnly: 'yes' }).post({ v: 1, key: KEY, op: 'hello' }).error.code, 'server');
});

test('cloud library: the app is told whether it can change anything, and connects without a key', async () => {
    const server = createFakeServer({ readOnly: 'without_key' });
    const reader = createServerStore({ key: '', fetch: server.fetch });
    await reader.open();
    assert.equal(await reader.canWrite(), false);
    await assert.rejects(() => reader.write('a.txt', u8('x')), { code: 'read_only' });
    assert.equal(await createServerStore({ key: KEY, fetch: server.fetch }).canWrite(), true);
});

test('cloud library: files of one name are numbered, hidden and odd names are left out, folders of one name are one', async () => {
    const { server, store } = await setup();
    const { make, library, FOLDER } = server;
    const a = make({ name: 'Artist', mimeType: FOLDER, parents: [library.id] });
    const b = make({ name: 'Artist', mimeType: FOLDER, parents: [library.id] });
    make({ name: 'song.json', parents: [a.id] }, u8('old'));
    make({ name: 'song.json', parents: [a.id] }, u8('newer'));
    make({ name: 'other.txt', parents: [b.id] }, u8('x'));
    make({ name: '.DS_Store', parents: [a.id] }, u8('x'));
    make({ name: 'a:b', parents: [a.id] }, u8('x'));
    const expected = ['Artist/other.txt', 'Artist/song (2).json', 'Artist/song.json'];
    assert.deepEqual(paths(await store.list()), expected);
    assert.deepEqual(paths(await store.list('Artist/')), expected);
    assert.deepEqual(await store.read('Artist/song (2).json'), u8('newer'));
    assert.equal(await store.delete('Artist/song (2).json'), true);
    assert.deepEqual(await store.read('Artist/song.json'), u8('old'));
    await assert.rejects(() => store.write('Artist/.hidden', u8('x')), BadPathError);
});

test('cloud library: the whole listing follows changes made straight in the folder', async () => {
    const { server, store } = await setup();
    await store.write('A/one.txt', u8('1'));
    assert.deepEqual(paths(await store.list()), ['A/one.txt']);
    const folder = server.live().find((f) => f.name === 'A');
    folder.name = 'B';
    server.files.get(folder.id).modifiedTime = new Date().toISOString();
    // a computer renames the folder: Drive reports only the folder
    server.make({ name: 'two.txt', parents: [folder.id] }, u8('2'));
    await store.write('C/three.txt', u8('3'));
    await store.delete('C/three.txt');
    assert.deepEqual(paths(await store.list('B/')), ['B/one.txt', 'B/two.txt']);
});

test('cloud library: a replaced file keeps its Drive ID, also after an upload, and empty folders are trashed', async () => {
    const { server, store } = await setup();
    await store.write('A/S/f.bin', u8('1'));
    const id = server.live().find((f) => f.name === 'f.bin').id;
    const big = new Uint8Array(700 * 1024).map((_, i) => i % 251);
    const { version } = await store.write('A/S/f.bin', big);
    assert.equal(server.live().find((f) => f.name === 'f.bin').id, id);
    assert.deepEqual(await store.read('A/S/f.bin'), big);
    await assert.rejects(() => store.write('A/S/f.bin', big, { ifVersion: 'stale' }), ConflictError);
    assert.equal((await store.stat('A/S/f.bin')).version, version);
    assert.equal(server.live().filter((f) => f.name.endsWith('.upload')).length, 0, 'no upload is left behind');
    await store.delete('A/S/f.bin');
    assert.equal(server.live().filter((f) => f.name === 'A' || f.name === 'S').length, 0);
});

test('cloud library: an upload goes through the server when the direct address cannot be reached', async () => {
    const { server } = await setup();
    const store = createServerStore({ key: KEY, fetch: (url, o) => (url === URL_ ? server.fetch(url, o) : Promise.reject(new Error('blocked'))) });
    const big = new Uint8Array(900 * 1024).map((_, i) => i % 241);
    await store.write('big.bin', big);
    assert.deepEqual(await store.read('big.bin'), big);
});

test('cloud library: every song.json in one call, rereading what changed', async () => {
    const { store } = await setup();
    await store.write('A/S/song.json', u8('{"a":"é"}'));
    await store.write('A/T/song.json', u8('{}'));
    await store.write('A/T/tab.gp', u8('x'));
    assert.deepEqual((await store.details()).map((i) => [i.path, i.text]).sort(), [['A/S/song.json', '{"a":"é"}'], ['A/T/song.json', '{}']]);
    await store.write('A/S/song.json', u8('{"a":2}'));
    await store.delete('A/T/song.json');
    const after = await store.details();
    assert.deepEqual(after.map((i) => [i.path, i.text]), [['A/S/song.json', '{"a":2}']]);
    assert.equal(after[0].version, (await store.stat('A/S/song.json')).version);
});

test('cloud library: a pack is opened in a few requests, and opened again from the device', async () => {
    const server = createFakeServer({});
    let requests = 0;
    const store = createServerStore({ key: KEY, fetch: (...a) => { if (JSON.parse(a[1].body).op === 'read') requests++; return server.fetch(...a); } });
    await store.open({ create: true });
    const files = new Map();
    const fs = {
        readTextFile: async (p) => { if (!files.has(p)) throw new Error('none'); return files.get(p); },
        writeTextFile: async (p, t) => { files.set(p, t); },
        readFile: async (p) => { if (!files.has(p)) throw new Error('none'); return files.get(p).slice(); },
        writeFile: async (p, b) => { files.set(p, b.slice()); },
        mkdir: async () => {},
        remove: async (p) => { files.delete(p); },
    };
    const cache = withMediaCache(store, { place: async () => ({ fs, root: 'c' }) });

    const manifest = { format: 'mpak', version: 1, song: { title: 'T' }, scores: [] };
    const entries = [];
    for (let i = 0; i < 12; i++) {
        const data = u8(`score ${i} `.repeat(100));
        const path = `score/${i}.gp`;
        manifest.scores.push({ id: `s${i}`, format: 'gp', path, sha256: await sha256(data) });
        entries.push({ name: path, data });
    }
    const pack = (await concatParts((await zipParts([{ name: 'manifest.json', data: u8(JSON.stringify(manifest)) }, ...entries], { unchecked: true })).parts));
    await store.write('A/S/p.mpak', pack);
    const open = async () => {
        const { version, size } = await store.stat('A/S/p.mpak');
        const opened = await openMpak(storeSource(store, 'A/S/p.mpak', size, version));
        assert.deepEqual(opened.scoreBytes('s11'), entries[11].data);
    };

    await open();
    assert.ok(requests <= 6, `${requests} read requests`);
    await cache.idle();
    requests = 0;
    await open();
    assert.equal(requests, 0);
});

test('cloud library: a reply the server packs is unpacked, and an upload goes straight to storage', async () => {
    const { server } = await setup();
    let packed = 0, direct = 0;
    const store = createServerStore({ key: KEY, fetch: async (url, o) => {
        const out = await server.fetch(url, o);
        if (url !== URL_) { direct++; return out; }
        const text = await out.text();
        if (JSON.parse(text).gz) packed++;
        return { status: out.status, text: async () => text };
    } });
    const long = u8(JSON.stringify({ a: 'é'.repeat(5000) }));
    await store.write('A/S/song.json', long);
    assert.deepEqual(await store.read('A/S/song.json'), long);
    assert.ok(packed > 0);
    const big = new Uint8Array(900 * 1024).map((_, i) => i % 239);
    const counts = [];
    await store.write('A/S/big.bin', big);
    assert.equal(direct, 1);
    assert.deepEqual(await store.read('A/S/big.bin', { onBytes: (n) => counts.push(n) }), big);
    assert.equal(counts.reduce((a, b) => a + b, 0), big.length);
});
