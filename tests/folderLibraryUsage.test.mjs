// Run with: node --test tests/folderLibraryUsage.test.mjs
// The figures the folder library gives Settings (storage diagram) and the backup card. Real library over a fake IndexedDB; the callers are checked by source pattern.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { libraryUsage, libraryCounts } from '../src/folderLibraryUsage.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

async function library(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Band/Album/Tune/Tune.gp5', u8('score a'));
    await s.write('Band/Album/Tune/take.mp3', new Uint8Array(1000));
    await s.write('Band/Album/Other/Other.gp5', u8('score b'));
    await s.write('_library/soundfonts/sf_1.sf2', new Uint8Array(500));   // where the folder library keeps SoundFonts
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack });
    if (on) await lib.refresh();
    return lib;
}

test('usage sorts a listing into kinds by path and extension', () => {
    const u = libraryUsage([{ path: 'A/B/C/C.gp5', size: 10 }, { path: 'A/B/C/take.MP3', size: 100 }, { path: 'soundfonts/sf_1', size: 7 }, { path: 'classtab/archive', size: 3 }, { path: 'A/B/C/C.mpak', size: 20 }]);
    assert.deepEqual(u, { tabs: 30, audio: 100, fonts: 7, classtab: 3 });
});

test('counts: songs without books, tabs as scores, files and bytes of the whole store', () => {
    const c = libraryCounts([{ path: 'a', size: 5 }, { path: 'b', size: 6 }], [{ kind: 'song', scores: [1, 2] }, { kind: 'song', scores: [1] }, { kind: 'book' }]);
    assert.deepEqual(c, { songs: 2, tabs: 3, files: 2, bytes: 11 });
});

test('flag on: stats gives the store\'s figures; flag off: null', async () => {
    const lib = await library();
    const st = await lib.stats();
    assert.equal(st.counts.songs, 2);
    assert.equal(st.counts.tabs, 2);
    assert.equal(st.counts.files, 4);
    assert.equal(st.counts.bytes, 7 + 1000 + 7 + 500);
    assert.deepEqual(st.usage, { tabs: 14, audio: 1000, fonts: 500, classtab: 0 });
    await noLibrary(async () => assert.equal(await (await library(false)).stats(), null));   // a device that keeps no library
});

test('callers: the diagram and the backup card use the figures only when the library gives them', () => {
    assert.match(src('utils/storageUsage.js'), /const folder = await folderLibraryStats\(\);\n\s+if \(folder\)/);
    assert.match(src('utils/storageUsage.js'), /if \(!lib\?\.enabled\) return null;/);
    assert.match(src('backupRestore.js'), /folderStats\n?\s*\? /);
});

test('Delete all data: eraseAll removes the library store and its cache database and nothing else; flag off does nothing', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Band/Album/Tune/Tune.gp5', u8('score'));
    s.close();
    await new Promise((resolve, reject) => { const r = fake.indexedDB.open('majestictab_db', 1); r.onsuccess = resolve; r.onerror = reject; });   // the old library database
    const names = async () => (await fake.indexedDB.databases()).map((d) => d.name).sort();
    await noLibrary(async () => assert.equal(await createFolderLibrary({ storage: flag(false), ...fake, readPack: noPack }).eraseAll(), null));   // a device that keeps no library
    assert.deepEqual(await names(), ['majestictab_db', 'majestictab_library_files']);
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    assert.ok((await names()).includes('majestictab_library_cache'));
    assert.deepEqual((await lib.eraseAll()).deleted, ['majestictab_library_files', 'majestictab_library_cache']);
    assert.deepEqual(await names(), ['majestictab_db']);
    assert.equal(lib.listSongs().length, 0, 'the lists are empty after the erase');
});

test('Delete all data: the flow erases the library after the old data, and the card counts the library when the flag is on', () => {
    const b = src('backupRestore.js');
    assert.ok(b.indexOf('await clearAllLibraryData();\n    try { await globalThis.majesticFolderLibrary?.eraseAll?.()') > 0);
    assert.match(b, /id="deleteStatSongs">\$\{folderStats \? folderStats\.counts\.songs/);
    assert.match(b, /Library files \(\$\{formatBytes\(folderStats\.counts\.bytes\)\}\)/);
});
