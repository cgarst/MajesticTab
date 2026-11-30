// Run with: node --test tests/folderLibrarySongs.test.mjs
// The read-only adapter that feeds the library's existing views from the folder library (flag on). Real data over a fake IndexedDB; libraryStore.js and libraryModal.js
// cannot be imported in node, so their hooks are checked by source patterns only and nothing here runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { saveBookJson, newBookJson } from '../src/storage/bookJson.js';
import { sha256 } from '../src/mpak/core/index.js';
import { viewToSong, folderLibrarySongs, folderLibrarySong, markFolderLibraryStale } from '../src/folderLibrarySongs.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const T = 'Band/Album/Tune', C = 'Custom Music/Etudes/Etude 1', C0 = 'Custom Music/Loose Etude', B = 'Band/Album/Books/Fake Book';

async function library(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('score a'));
    await saveSongJson(s, T, { base: null, next: { ...newSongJson(), pinned: true } });
    await s.write(`${C}/Etude.gp5`, u8('score b'));
    await s.write(`${C0}/Loose.gp5`, u8('score c'));
    const pdf = u8('%PDF book'); const psha = await sha256(pdf);
    await s.write(`${B}/fake.pdf`, pdf);
    await saveBookJson(s, B, { base: null, next: { ...newBookJson(), pdfs: { [psha]: { label: 'Vol 1', pages: 100 } } } });
    await saveSongJson(s, `${B}/Slice`, { base: null, next: { ...newSongJson(), song: { artist: 'Band', album: 'Album' }, tabs: { [psha]: { book: psha, startPage: 2, endPage: 4 } } } });
    await s.write('loose.gp5', u8('unfiled'));
    s.close();
    const calls = { refresh: 0 };
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack });
    const refresh = lib.refresh.bind(lib);
    const wrapped = Object.create(lib, { refresh: { value: () => { calls.refresh++; return refresh(); } } });
    return { lib: wrapped, calls };
}

test('flag off: null at once, no read, so the old records are read (byte for byte the old path)', () => noLibrary(async () => {
    const { lib, calls } = await library(false);
    assert.equal(await folderLibrarySongs(lib), null);
    assert.equal(folderLibrarySong('Band/Album/Tune', lib), null);
    assert.equal(await folderLibrarySongs(null), null);   // no hook installed either
    assert.equal(calls.refresh, 0);
}));

test('flag on: songs come as old-shape records with the path as id, the score sha as tab id, pinned from song.json', async () => {
    const { lib } = await library();
    markFolderLibraryStale();
    const songs = await folderLibrarySongs(lib);
    const byId = Object.fromEntries(songs.map((s) => [s.id, s]));
    const t = byId[T];
    assert.equal(t.title, 'Tune'); assert.equal(t.artist, 'Band'); assert.equal(t.album, 'Album');
    assert.equal(t.pinned, true); assert.equal(t.isCustom, false); assert.equal(t.isAlbumTabContainer, false);
    assert.equal(t.tabOptions.length, 1);
    assert.match(t.tabOptions[0].id, /^[0-9a-f]{64}$/); assert.equal(t.defaultTabId, t.tabOptions[0].id);
    assert.equal(folderLibrarySong(T, lib).id, T);
    assert.equal(folderLibrarySong('song_123', lib), null);   // an old id is not a path
});

test('custom songs: a folder is the album, a song with no folder is at the root; a book is not listed but its slice is; unfiled files are not songs', async () => {
    const { lib } = await library();
    markFolderLibraryStale();
    const byId = Object.fromEntries((await folderLibrarySongs(lib)).map((s) => [s.id, s]));
    assert.deepEqual([byId[C].isCustom, byId[C].artist, byId[C].album, byId[C].folderPath], [true, 'Custom Music', 'Etudes', 'Etudes']);
    assert.deepEqual([byId[C0].isCustom, byId[C0].album, byId[C0].folderPath], [true, '', null]);
    assert.equal(byId[B], undefined);
    const slice = byId[`${B}/Slice`];
    assert.deepEqual([slice.artist, slice.album, slice.tabOptions[0].startPage, slice.tabOptions[0].endPage], ['Band', 'Album', 2, 4]);
    assert.equal(Object.keys(byId).some((id) => id.endsWith('loose.gp5')), false);
    assert.equal(viewToSong({ path: B, kind: 'book' }), null);
});

test('the tree is read at the first use and again only after the library opens', async () => {
    const { lib, calls } = await library();
    markFolderLibraryStale();
    await folderLibrarySongs(lib); await folderLibrarySongs(lib);
    assert.equal(calls.refresh, 1);
    markFolderLibraryStale();
    await folderLibrarySongs(lib);
    assert.equal(calls.refresh, 2);
});

test('source patterns: the two views read the adapter first, the old records only as the flag-off branch; opening goes by path', () => {
    const store = src('libraryStore.js');
    assert.match(store, /getLibraryHierarchy\(\) \{\n\s+const songs = \(await folderLibrarySongs\(\)\) \?\? await getAllSongs\(\);/);
    assert.match(store, /instrumentMode = getInstrumentMode\(\)\) \{\n\s+const songs = \(await folderLibrarySongs\(\)\) \?\? await getAllSongs\(\);/);
    assert.equal(/export async function getAllSongs\(\) \{\n\s+const db/.test(store), true);   // the old reader itself is unchanged
    const modal = src('libraryModal.js');
    assert.match(modal, /async function loadSongTab\(song, tabOption, setlistContext = \{\}\) \{\n\s+if \(pathLibrary\(song\?\.id\)\) return openLibraryPath\(/);
    assert.match(modal, /initLibraryTopBar\(\);\n\s+markFolderLibraryStale\(\);/);
    assert.equal((modal.match(/getPlayableSong\(/g) || []).length, 6);   // six read-only sites: play or add to setlist (the fifth is the Recents row's add to setlist, library writes 1), and the tab picker of the "n tabs" button
    assert.doesNotMatch(modal, /folderLibraryList|Folder library \(preview\)/);
});

test('library writes 5: a failed tree read shows the toast "The library could not be read", keeps what was loaded and is tried again', async () => {
    const { lib } = await library();
    markFolderLibraryStale();
    const toasts = [];
    const toast = (...a) => toasts.push(a);
    const good = await folderLibrarySongs(lib, toast);
    assert.ok(good.length > 0);
    assert.deepEqual(toasts, []);   // a good read shows nothing
    markFolderLibraryStale();
    const broken = Object.create(lib, { refresh: { value: async () => { throw new Error('store unreadable'); } } });
    const kept = await folderLibrarySongs(broken, toast);
    assert.equal(kept.length, good.length);   // what was loaded stays listed
    assert.deepEqual(toasts, [['The library could not be read', 'error', 6000, 'folder-library-read']]);
    await folderLibrarySongs(lib, toast);   // still stale: read again, and nothing more is shown
    assert.equal(toasts.length, 1);
    markFolderLibraryStale();
    const empty = createFolderLibrary({ storage: flag(true), ...createFakeIndexedDb(), readPack: noPack, createStore: () => ({ open: async () => { throw new Error('IndexedDB is not available here'); }, close() {} }) });
    assert.deepEqual(await folderLibrarySongs(empty, toast), []);
    assert.equal(toasts.length, 2);   // a first read that fails is not a silently empty list
    assert.equal(await folderLibrarySongs({ enabled: false }, toast), null);   // flag off: no toast, no read
    assert.equal(toasts.length, 2);
});
