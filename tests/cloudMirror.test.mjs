// A server library read the way the app reads it: the pretend server, the local copy (storage/cloudMirror.js) and the reader
// as WebAssembly, which is the build the Scripting app runs. Skipped where that has not been built:
//   cargo rustc --release --lib --target wasm32-unknown-unknown --crate-type cdylib   (in build/tauri/library-read)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakeServer, KEY, URL_ } from './storage/fakeAppsScript.mjs';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { createHttpLibraryStore } from '../src/storage/httpLibraryStore.js';
import { pin } from '../src/storage/libraryRecords.js';
import { newSongJson } from '../src/storage/songJson.js';
import { prepareMirror, savedMirror, savedCopy } from '../src/storage/cloudMirror.js';
import { createFolderLibrary } from '../src/folderLibrary.js';
import { zipParts, concatParts, sha256 } from '../src/mpak/core/index.js';

const WASM = new URL('../build/tauri/library-read/target/wasm32-unknown-unknown/release/library_read.wasm', import.meta.url);
const u8 = (s) => new TextEncoder().encode(s);

// the host of build/scripting/app/bridge.ts, over node's files
function wasmRead(place, state, known, onEvent) {
    let wasm, next = 0;
    const open = new Map(), events = [];
    const memory = () => new Uint8Array(wasm.memory.buffer);
    const text = (at, length) => new TextDecoder().decode(memory().slice(at, at + length));
    const host = {
        open(at, length) {
            try { open.set(++next, fs.readFileSync(path.join(place.root, text(at, length)))); return next; } catch { return -1; }
        },
        size: (h) => open.get(h).length,
        read(h, offset, into, length) { const got = open.get(h).subarray(offset, offset + length); memory().set(got, into); return got.length; },
        close: (h) => open.delete(h),
        emit: (at, length) => events.push(JSON.parse(text(at, length))),
    };
    wasm = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(WASM)), { host }).exports;
    const request = u8(JSON.stringify({ listing: place.listing.map((e) => ({ ...e, remoteOnly: false })), state, known }));
    const at = wasm.alloc(request.length);
    memory().set(request, at);
    wasm.library_read(at, request.length);
    const finish = events.pop();
    delete finish.type;
    for (const e of events) onEvent(e);
    return finish;
}

const nodeFs = {
    readFile: async (p) => new Uint8Array(await fsp.readFile(p)),
    readTextFile: (p) => fsp.readFile(p, 'utf8'),
    writeFile: (p, d) => fsp.writeFile(p, d),
    writeTextFile: (p, t) => fsp.writeFile(p, t),
    mkdir: (p, o) => fsp.mkdir(p, o),
};

test('a server library is listed from a copy of its JSON files; tabs and audio are not downloaded', { skip: !fs.existsSync(WASM) }, async (t) => {
    const server = createFakeServer();
    const store = createHttpLibraryStore({ url: URL_, key: KEY, fetch: server.fetch, wait: async () => {} });
    await store.open({ create: true });

    const manifest = { format: 'mpak', version: 1, type: 'song', id: 'p1', title: 'Packed', artist: 'Band', scores: [{ id: 's1', path: 'scores/a.gp5', format: 'gp5', sha256: await sha256(u8('a packed score')) }] };
    const pack = concatParts((await zipParts([
        { name: 'manifest.json', data: u8(JSON.stringify(manifest)) },
        { name: 'scores/a.gp5', data: u8('a packed score') },
    ], { unchecked: true })).parts);
    await store.write('Band/Album/Plain/Plain.gp5', u8('a plain score'));
    await store.write('Band/Album/Plain/song.json', u8(JSON.stringify({ ...newSongJson(), pinned: true })));
    await pin(store, { kind: 'artist', name: 'Band' });
    await store.write('Band/Album/Plain/audio.flac', new Uint8Array(50000));
    await store.write('Band/Album/Packed/Packed.mpak', pack);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-mirror-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const reads = [];
    const read = store.read;
    store.read = (p, o) => { reads.push(p); return read.call(store, p, o); };
    Object.assign(store, {
        libraryPlace: { kind: 'server', root: 'the server' }, cacheName: 'mirror-test',
        prepareRead: () => prepareMirror({ store, fs: nodeFs, root }),
    });
    const lib = createFolderLibrary({ storage: { getItem: () => null, setItem() {}, removeItem() {} }, ...createFakeIndexedDb(), createStore: () => store, nativeRead: wasmRead });
    await lib.refresh();
    const songs = lib.listSongs();
    assert.equal(songs.length, 2);

    // the next launch lists the library from the copy, with no server
    const offline = createHttpLibraryStore({ url: URL_, key: KEY, fetch: async () => { throw new Error('offline'); }, wait: async () => {} });
    Object.assign(offline, { libraryPlace: store.libraryPlace, cacheName: store.cacheName, open: async () => true, savedPlace: () => savedMirror({ fs: nodeFs, root }), deviceCopy: () => savedCopy({ fs: nodeFs, root }) });
    const again = createFolderLibrary({ storage: { getItem: () => null, setItem() {}, removeItem() {} }, ...createFakeIndexedDb(), createStore: () => offline, nativeRead: wasmRead });
    assert.equal(await again.readSaved(), true);
    assert.equal(again.listSongs().length, 2);
    assert.deepEqual((await again.readPins()).artists, ['Band']);
    assert.equal(songs.filter((s) => s.pinned).length, 1);
    assert.deepEqual((await lib.readPins()).artists, ['Band']);
    assert.ok(!reads.includes('Band/Album/Plain/audio.flac'));
    assert.ok(!fs.existsSync(path.join(root, 'files/Band/Album/Plain/audio.flac')));
    assert.ok(fs.existsSync(path.join(root, 'files/Band/Album/Plain/Plain.gp5')), 'a score no song.json indexes is fetched to be hashed');
    assert.ok(fs.statSync(path.join(root, 'files/Band/Album/Packed/Packed.mpak')).size > 0);
    assert.ok(!fs.readFileSync(path.join(root, 'files/Band/Album/Packed/Packed.mpak')).includes('a packed score'), 'only the manifest of a pack is kept');

    reads.length = 0;
    await lib.refresh();
    assert.deepEqual(reads, [], 'a second read fetches nothing that has not changed');

    // setlists come from the copy, with what was changed here since it was made laid over it: no request per visit
    Object.assign(store, { deviceCopy: () => savedCopy({ fs: nodeFs, root }) });
    await lib.saveSetlist('s1', (d) => { d.name = 'Old'; });
    await lib.refresh();
    await lib.saveSetlist('s2', (d) => { d.name = 'New'; });
    const names = async () => (await lib.readSetlists()).map((r) => r.name).sort();
    const { list, readMany } = store;
    store.list = store.readMany = async () => { throw new Error('asked the server'); };
    assert.deepEqual(await names(), ['New', 'Old']);
    Object.assign(store, { list, readMany });
    await lib.deleteSetlist('s1');
    assert.deepEqual(await names(), ['New']);
    await lib.refresh();
    assert.deepEqual(await names(), ['New']);
    lib.close();
});

test('a book records its PDF fingerprint on the server, and a new device then does not download the book', { skip: !fs.existsSync(WASM) }, async (t) => {
    const server = createFakeServer();
    const store = createHttpLibraryStore({ url: URL_, key: KEY, fetch: server.fetch, wait: async () => {} });
    await store.open({ create: true });
    const pdf = u8('%PDF a book'), hash = await sha256(pdf);
    const B = 'Custom Music/Books/Fake';
    await store.write(`${B}/Fake.pdf`, pdf);
    await store.write(`${B}/book.json`, u8(JSON.stringify({ format: 'majestictab_book', version: 1, book: { title: 'Fake' }, pdfs: { [hash]: { label: 'Fake' } }, ignored: [] })));

    const mirror = async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-book-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        await prepareMirror({ store, fs: nodeFs, root });
        return fs.existsSync(path.join(root, 'files', B, 'Fake.pdf'));
    };
    assert.equal(await mirror(), true);
    const saved = JSON.parse(new TextDecoder().decode(await store.read(`${B}/book.json`)));
    assert.deepEqual(saved.index.scores['Fake.pdf'], { size: pdf.length, sha256: hash });
    // a page range of the book makes the reader want the fingerprint: it takes the recorded one, the PDF not being here
    await store.write(`${B}/Tune/song.json`, u8(JSON.stringify(newSongJson())));
    assert.equal(await mirror(), false);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-book-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    Object.assign(store, { libraryPlace: { kind: 'server', root: 'the server' }, cacheName: 'book-test', prepareRead: () => prepareMirror({ store, fs: nodeFs, root }) });
    const failed = [];
    const read = (...a) => { const out = wasmRead(...a); if (out.status !== 'done') failed.push(out); return out; };
    const lib = createFolderLibrary({ storage: { getItem: () => null, setItem() {}, removeItem() {} }, ...createFakeIndexedDb(), createStore: () => store, nativeRead: read });
    await lib.refresh();
    assert.deepEqual(failed, []);
    assert.ok(lib.getSong(`${B}/Tune`));
    assert.ok(!fs.existsSync(path.join(root, 'files', B, 'Fake.pdf')));
});
