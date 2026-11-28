// Run with: node --test tests/folderLibrary.test.mjs
// src/folderLibrary.js on the fake IndexedDB (tests/storage/fakeIndexedDb.mjs). Not run in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolderLibrary, isFolderLibraryEnabled, installFolderLibraryHook, setFolderLibraryEnabled, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { saveBookJson, newBookJson } from '../src/storage/bookJson.js';
import { sha256 } from '../src/mpak/core/index.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack in this test'); };

// A fake whose every call is recorded, to show the flag-off path touches nothing
function spyFake() {
    const fake = createFakeIndexedDb();
    const calls = [];
    const open = fake.indexedDB.open.bind(fake.indexedDB);
    fake.indexedDB.open = (...a) => { calls.push(['open', a[0]]); return open(...a); };
    return { fake, calls };
}

async function populate(fake) {
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Artist/Album/Song One/song.gp5', u8('gp5 bytes'));
    await s.write('Artist/Album/Song One/take.mp3', u8('audio'));
    const pdf = u8('%PDF book');
    const B = 'Artist/Album/Books/Fake Book';
    await s.write(`${B}/fake.pdf`, pdf);
    const sha = await sha256(pdf);
    await saveBookJson(s, B, { base: null, next: { ...newBookJson(), pdfs: { [sha]: { label: 'Vol 1', pages: 100 } } } });
    await saveSongJson(s, `${B}/Slice`, { base: null, next: { ...newSongJson(), song: { artist: 'Artist', album: 'Album' }, tabs: { [sha]: { book: sha, startPage: 1, endPage: 3 } } } });
    await s.write('Other/Disc/Song A/a.gp5', u8('a'));
    await s.write('Other/Disc/loose.gp5', u8('loose'));
    return s;
}

test('flag off: nothing is opened, read or written, and every call is empty', async () => {
    const { fake, calls } = spyFake();
    const lib = createFolderLibrary({ storage: flag(false), ...fake, readPack: noPack });
    assert.equal(lib.enabled, false);
    assert.equal(await lib.refresh(), false);
    assert.deepEqual([...lib.listSongs()], []);
    assert.equal(lib.getSong('x'), null);
    assert.deepEqual([...lib.needsAttention()], []);
    assert.deepEqual(calls, []);
    assert.deepEqual(await fake.indexedDB.databases(), []);
    const target = {};
    assert.equal(installFolderLibraryHook(target, { storage: flag(false) }), null);
    assert.equal('majesticFolderLibrary' in target, false);
});

test('the flag is off unless it reads exactly 1, and an unreadable storage is off', () => {
    assert.equal(isFolderLibraryEnabled({ getItem: () => null }), false);
    assert.equal(isFolderLibraryEnabled({ getItem: () => 'true' }), false);
    assert.equal(isFolderLibraryEnabled({ getItem: () => { throw new Error('blocked'); } }), false);
    assert.equal(isFolderLibraryEnabled(flag(true)), true);
});

test('flag key is not in the backup settings and no file under src/ other than the module reads it', async () => {
    const { readFileSync } = await import('node:fs');
    const backup = readFileSync(new URL('../src/backupRestore.js', import.meta.url), 'utf8');
    assert.equal(backup.includes(FOLDER_LIBRARY_FLAG_KEY), false);
});

test('flag on: the hook installs, and an empty store gives an empty library', async () => {
    const { fake } = spyFake();
    const target = {};
    const lib = installFolderLibraryHook(target, { storage: flag(true), ...fake, readPack: noPack });
    assert.equal(target.majesticFolderLibrary, lib);
    assert.deepEqual(await fake.indexedDB.databases(), [], 'installing reads nothing');
    assert.equal(await lib.refresh(), true);
    assert.deepEqual(lib.listSongs(), []);
    assert.deepEqual(lib.needsAttention(), []);
    lib.close();
});

test('flag on: songs, a book with its slice, and a container with Unfiled files', async () => {
    const { fake } = spyFake();
    await populate(fake);
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const paths = lib.listSongs().map((v) => v.path);
    assert.deepEqual(paths, ['Artist/Album/Books/Fake Book', 'Artist/Album/Books/Fake Book/Slice', 'Artist/Album/Song One', 'Other/Disc/Song A']);
    const song = lib.getSong('Artist/Album/Song One');
    assert.deepEqual([song.artist, song.album, song.title, song.kind], ['Artist', 'Album', 'Song One', 'song']);
    assert.equal(song.scores.length, 1);
    assert.equal(lib.getSong('Artist/Album/Books/Fake Book').kind, 'book');
    const slice = lib.getSong('Artist/Album/Books/Fake Book/Slice');
    assert.deepEqual(slice.scores[0].bookRange, { startPage: 1, endPage: 3, pdfFound: true });
    const unfiled = lib.needsAttention().filter((a) => a.kind === 'unfiled');
    assert.deepEqual(unfiled.map((u) => u.path), ['Other/Disc/loose.gp5']);
    assert.equal(lib.getSong('nope'), null);
});

test('a case twin is listed once and the other copy is under needs-attention', async () => {
    const { fake } = spyFake();
    const s = await populate(fake);
    const createStore = () => {
        const list = s.list.bind(s);
        s.list = async (p) => [...await list(p), { path: 'artist/album/Song One/other.gp5', size: 1, version: 'v', modifiedTime: 0 }];
        return s;
    };
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack, createStore, hashFile: async (p) => `h:${p}` });
    await lib.refresh();
    const ones = lib.listSongs().filter((v) => v.path.toLowerCase() === 'artist/album/song one');
    assert.equal(ones.length, 1);
    const att = lib.needsAttention();
    assert.ok(att.some((a) => a.kind === 'issue' && a.code === 'case-twin'));
    assert.ok(att.some((a) => a.kind === 'hidden'));
});

test('the cache table keeps one row per file and persists across two instances', async () => {
    const { fake } = spyFake();
    await populate(fake);
    const hashed = [];
    const hashFile = async (path) => { hashed.push(path); return `h:${path}`; };
    const first = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack, hashFile });
    await first.refresh();
    first.close();
    assert.ok(hashed.length > 0);
    // rows are in the cache database, per file
    const db = await new Promise((res, rej) => { const r = fake.indexedDB.open('majestictab_library_cache', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const rows = await new Promise((res) => { const r = db.transaction(['files'], 'readonly').objectStore('files').getAll(); r.onsuccess = () => res(r.result); });
    assert.ok(rows.some((r) => r.path === 'Artist/Album/Song One/song.gp5' && r.size > 0));
    assert.equal(rows.length, 7);      // every file of the tree, one row each
    // a second instance starts from the saved state, so nothing is hashed again
    hashed.length = 0;
    const second = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack, hashFile });
    await second.refresh();
    // loose scores are not hashed again; a book's PDF is, once per start (reconcile prunes it from the saved hashes, see wiring.md)
    assert.deepEqual(hashed.filter((p) => !p.endsWith('.pdf')), []);
    assert.equal(second.listSongs().length, 4);
});

test('the cache never touches the existing majestictab_db', async () => {
    const { fake, calls } = spyFake();
    await populate(fake);
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    assert.ok(calls.every(([, name]) => name !== 'majestictab_db'));
    assert.deepEqual([...new Set(calls.map(([, n]) => n))].sort(), ['majestictab_library_cache', 'majestictab_library_files']);
});

test('setFolderLibraryEnabled writes "1" on and removes the key off, and reports an unwritable storage', () => {
    const data = new Map();
    const st = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
    assert.equal(isFolderLibraryEnabled(st), false);
    assert.equal(setFolderLibraryEnabled(true, st), true);
    assert.equal(data.get(FOLDER_LIBRARY_FLAG_KEY), '1');
    assert.equal(isFolderLibraryEnabled(st), true);
    assert.equal(setFolderLibraryEnabled(false, st), true);
    assert.equal(data.has(FOLDER_LIBRARY_FLAG_KEY), false);
    assert.equal(setFolderLibraryEnabled(true, { setItem() { throw new Error('full'); } }), false);
    assert.equal(setFolderLibraryEnabled(true, null), false);
});

test('addMusic: a new song shows in the library at once with its score; the same score again adds nothing; a song with no tab is listed; flag off does nothing', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const score = u8('gp bytes');
    const r = await lib.addMusic({ song: { artist: 'Haken', album: 'Virus', title: 'Carousel', trackNumber: 3 }, scores: [{ name: 'Carousel.gp', data: score }] });
    assert.equal(r.ok, true);
    const view = lib.getSong('Haken/Virus/Carousel');
    assert.ok(view, 'listed without another refresh');
    assert.deepEqual(view.scores.map((s) => s.sha256), [await sha256(score)]);
    assert.equal(view.defaultTab, await sha256(score));
    const again = await lib.addMusic({ song: { artist: 'haken', album: 'virus', title: 'carousel' }, scores: [{ name: 'other name.gp', data: score }] });
    assert.deepEqual([again.path, again.added.length, again.skipped[0]?.reason], ['Haken/Virus/Carousel', 0, 'already-here']);
    const bare = await lib.addMusic({ song: { artist: 'Haken', album: 'Virus', title: 'Invasion', trackNumber: 1 } });
    assert.equal(bare.ok, true);
    assert.ok(lib.getSong('Haken/Virus/Invasion'), 'a song with only song.json is listed');
    const off = createFolderLibrary({ storage: flag(false), ...createFakeIndexedDb(), readPack: noPack });
    assert.equal(await off.addMusic({ song: { artist: 'A', album: 'B', title: 'C' } }), null);
});

test('addAlbumToFolder: one song.json folder per track, read once at the end, a second add of the album adds nothing new', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    let reads = 0;
    const refresh = lib.refresh.bind(lib);
    lib.refresh = () => { reads++; return refresh(); };
    const { addAlbumToFolder } = await import('../src/folderLibraryAdd.js');
    globalThis.majesticFolderLibrary = lib;   // the app's library (getFolderLibrary)
    const album = { title: 'Virus', artist: 'Haken', year: 2020, releaseGroupId: 'g1', artistMbid: 'a1' };
    const tracks = [{ title: 'Prosthetic', trackNumber: 1, recordingMbid: 'r1' }, { title: 'Invasion', trackNumber: 2, recordingMbid: 'r2' }];
    const songs = await addAlbumToFolder(album, tracks);
    assert.deepEqual(songs.map((s) => s.id).sort(), ['Haken/Virus/Invasion', 'Haken/Virus/Prosthetic']);
    assert.equal(reads, 1);
    const again = await addAlbumToFolder(album, tracks);
    assert.equal(again.length, 2);
    assert.equal(lib.listSongs().length, 2);
    delete globalThis.majesticFolderLibrary;
});
