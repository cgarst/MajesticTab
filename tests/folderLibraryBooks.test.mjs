// Run with: node --test tests/folderLibraryBooks.test.mjs
// Books with the folder library flag on: an album book from book.json (one tab option per PDF), opened whole through its path. libraryModal.js and libraryStore.js
// cannot be imported in node, so their hooks are checked by source patterns only. Nothing here runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveBookJson, newBookJson } from '../src/storage/bookJson.js';
import { sha256 } from '../src/mpak/core/index.js';
import { folderLibrarySongs, folderAlbumBookTabs, addFolderBooksToArtists, markFolderLibraryStale, sliceOf, viewToSong } from '../src/folderLibrarySongs.js';
import { resolveByPath, fileForPath } from '../src/folderLibraryPath.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const B = 'Band/Album/Books/Fake Book', B2 = 'Custom Music/Etudes/Books/Etude Book';

async function library(on = true, { bookJson = true } = {}) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const pdf = u8('%PDF book'); const psha = await sha256(pdf);
    await s.write(`${B}/fake.pdf`, pdf);
    if (bookJson) await saveBookJson(s, B, { base: null, next: { ...newBookJson(), book: { title: 'The Fake Book' }, pdfs: { [psha]: { label: 'Volume 1', pages: 100 } } } });
    await s.write(`${B2}/a.pdf`, u8('%PDF a')); await s.write(`${B2}/b.pdf`, u8('%PDF b'));
    await saveBookJson(s, B2, { base: null, next: newBookJson() });
    s.close();
    return createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack });
}

test('an album book: one tab option per PDF, with book.json label and pages for a one-PDF book, the file name otherwise', async () => {
    const lib = await library(); markFolderLibraryStale();
    await folderLibrarySongs(lib);
    const tabs = folderAlbumBookTabs('Band', 'Album', lib);
    assert.deepEqual(tabs.map((t) => [t.id, t.name, t.fileType, t.folderBookPath, t.pages]), [['fake.pdf', 'Volume 1.pdf', 'pdf', B, 100]]);
    const custom = folderAlbumBookTabs('Custom Music', 'Etudes', lib);
    assert.deepEqual(custom.map((t) => t.name), ['a.pdf', 'b.pdf']);
    assert.deepEqual(folderAlbumBookTabs('Band', 'Other', lib), []);
    assert.equal(folderAlbumBookTabs('band', 'ALBUM', lib).length, 1, 'names match without case');
});

test('no library here: null at once (the caller reads the old album record); before the first read an empty list', async () => {
    await noLibrary(async () => assert.equal(folderAlbumBookTabs('Band', 'Album', await library(false)), null));
    assert.equal(folderAlbumBookTabs('Band', 'Album', null), null);
    const lib = await library();
    assert.deepEqual(folderAlbumBookTabs('Band', 'Album', lib), []);
});

test('a book is no song row, and opening a book PDF reads the whole file with no song id (no recents record)', async () => {
    const lib = await library(); markFolderLibraryStale();
    const songs = await folderLibrarySongs(lib);
    assert.equal(songs.some((s) => s.id === B), false);
    const r = resolveByPath(B, 'fake.pdf', lib);
    assert.equal(r.scoreBytesRef.kind, 'book-file'); assert.equal(r.scoreBytesRef.path, `${B}/fake.pdf`);
    const file = await fileForPath(B, 'fake.pdf', lib);
    assert.equal(file.name, 'fake.pdf'); assert.equal(file.librarySongId, null); assert.equal(file.songTitle, 'The Fake Book');
    assert.equal(new TextDecoder().decode(await file.arrayBuffer()), '%PDF book');
    assert.equal((await fileForPath(B, null, lib)).name, 'fake.pdf', 'the only PDF opens with no name given');
    assert.equal(await fileForPath(B2, null, lib), null, 'two PDFs and none named: nothing opens');
    assert.equal(await fileForPath(B, 'missing.pdf', lib), null);
});

test('a PDF that cannot be read answers null (the caller toasts)', async () => {
    const lib = await library(); markFolderLibraryStale(); await folderLibrarySongs(lib);
    const failing = Object.create(lib, { readFile: { value: async () => { throw new Error('gone'); } } });
    assert.equal(await fileForPath(B, 'fake.pdf', failing), null);
});

test('source patterns: books open, change and go through the folder library', () => {
    const modal = src('libraryModal.js');
    assert.match(modal, /const book = tabOption\?\.folderBookPath;[\s\S]{0,200}showToast\(book \? BOOK_NOT_OPENED/);
    // adding songs from a book and removing a book go to the folder library (slices, the book removal note); only the album's manage menu still says not yet
    // the album's books menu has its folder library version (open, move to another album, remove): no book action says "not yet" any more
    assert.equal((modal.match(/getFolderLibrary\(\)\?\.enabled\) \{ showToast\(BOOKS_NOT_CHANGED/g) || []).length, 0);
    assert.match(modal, /await manageFolderBooks\(btn, selectedArtist\.name, btn\.dataset\.albumTitle\);/);
    assert.match(modal, /getFolderLibrary\(\)\.addSlices\(source\.folderBookPath, sha,/);
    assert.match(modal, /openPathDeleteBook\(tab\.folderBookPath,/);
});

test('the artist rows count the folder library\'s books: albums get their book tabs, flag off changes nothing', async () => {
    const lib = await library(); markFolderLibraryStale();
    await folderLibrarySongs(lib);
    const make = () => [{ name: 'Band', isCustom: false, rootBooks: 0, albums: [{ title: 'Album', tabOptions: [] }] },
        { name: 'Custom Music', isCustom: true, rootBooks: 0, albums: [{ title: 'Etudes', tabOptions: [] }] }];
    const on = addFolderBooksToArtists(make(), lib);
    assert.equal(on[0].albums[0].tabOptions.length, 1);
    assert.equal(on[1].albums[0].tabOptions.length, 2);
    const only = addFolderBooksToArtists([], lib);   // no song at all: the custom book still gives Custom Music its row
    assert.equal(only.length, 1);
    assert.equal(only[0].name, 'Custom Music');
    assert.deepEqual(only[0].albums.map((a) => [a.title, a.tabOptions.length]), [['Etudes', 2]]);   // and the folder the book is in
    const off = addFolderBooksToArtists(make(), await library(false));
    assert.equal(off[0].albums[0].tabOptions.length, 0);
});

test('a slice of a book is listed in the folder that holds the book (the root for a root book), not under a folder of the book\'s name; a plain custom song keeps its folder path', () => {
    assert.deepEqual(sliceOf('Custom Music/Books/Jazz Real Book/Equinox'), { book: 'Jazz Real Book', parent: 'Custom Music/Books/Jazz Real Book' });
    assert.equal(sliceOf('Band/Album/Tune'), null);
    assert.equal(sliceOf('Band/Album/Books/Fake Book'), null, 'a book folder itself is not a slice');
    const eq = viewToSong({ path: 'Custom Music/Books/Jazz Real Book/Equinox', title: 'Equinox', artist: 'Custom Music', album: 'Custom Music' });
    assert.equal(eq.album, ''); assert.equal(eq.folderPath, null); assert.equal(eq.artist, 'Custom Music');
    const inFolder = viewToSong({ path: 'Custom Music/Jazz/Books/Jazz Real Book/Equinox', title: 'Equinox' });
    assert.equal(inFolder.album, 'Jazz'); assert.equal(inFolder.folderPath, 'Jazz');
    const plain = viewToSong({ path: 'Custom Music/Etudes/Warmup', title: 'Warmup' });
    assert.equal(plain.album, 'Etudes');
});

test('a custom book as the app writes it (no artist or album in book.json) is listed by its place, and alone still gives the library a row', () => {
    // the views of real custom books: book.json holds only the title
    const book = (path) => ({ kind: 'book', path, artist: null, album: null, bookInfo: { title: 'B', pdfs: [{ rel: 'B.pdf', label: 'B' }] } });
    const lib = { enabled: true, snapshot: () => ({}), listSongs: () => [book('Custom Music/Books/Root'), book('Custom Music/Jazz/Standards/Books/Deep')] };
    assert.equal(folderAlbumBookTabs('Custom Music', 'Custom Music', lib).length, 1);
    assert.equal(folderAlbumBookTabs('Custom Music', 'Jazz/Standards', lib).length, 1);
    const [custom, ...others] = addFolderBooksToArtists([], lib);
    assert.equal(others.length, 0);
    assert.equal(custom.name, 'Custom Music');
    assert.equal(custom.rootBooks, 1);
    assert.deepEqual(custom.albums.map((a) => [a.title, a.tabOptions.length]), [['Jazz/Standards', 1]]);
});
