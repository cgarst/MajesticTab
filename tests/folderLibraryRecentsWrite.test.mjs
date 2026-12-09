// Run with: node --test tests/folderLibraryRecentsWrite.test.mjs
// Library writes 1: with the flag on a path open is recorded in this device's `_library/recents` file and the Recents view reads every device's file merged.
// Real folder library over a fake IndexedDB. libraryStore.js, main.js and libraryModal.js are not importable in node, so their hooks are source patterns only;
// nothing here runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCacheTable, deviceName, FOLDER_LIBRARY_DEVICE_KEY } from '../src/folderLibrary.js';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { recordOpen, listRecords, recordPath, deviceFileStem } from '../src/storage/libraryRecords.js';
import { recordPathOpen, folderRecents, resetRecentDedupe } from '../src/folderLibraryRecents.js';
import { markFolderLibraryStale } from '../src/folderLibrarySongs.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const T = 'Band/Album/Tune', T2 = 'Band/Album/Other';

async function library(on = true, deviceId = 'phone') {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('score a'));
    await s.write(`${T2}/Other.gp5`, u8('score b'));
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack, deviceId });
    return { lib, fake };
}

test('flag off: nothing is recorded, nothing is read, the store is never opened', () => noLibrary(async () => {
    resetRecentDedupe();
    const { lib } = await library(false);
    assert.equal(await recordPathOpen({ path: T }, lib), null);
    assert.equal(await lib.recordOpen(T), null);
    assert.equal(await lib.readRecents(), null);
    assert.equal(await folderRecents(15, lib), null);
    assert.equal(await folderRecents(15, null), null);
    assert.equal(await recordPathOpen({ path: T }, null), null);
}));

test('flag on: an open of a path song is recorded in cache, newest first, one entry per path, never in the library folder', async () => {
    resetRecentDedupe();
    const { lib, fake } = await library();
    await recordPathOpen({ librarySongId: T, tabId: 'a'.repeat(64) }, lib, 1000);
    await recordPathOpen({ path: T2, sha256: null }, lib, 2000);
    await recordPathOpen({ path: T }, lib, 9000);   // opened again later: the same entry moves to the top
    const entries = await lib.readRecents();
    assert.deepEqual(entries.map((e) => e.path), [T, T2]);
    const check = createIndexedDbStore(fake); await check.open({});
    const { records } = await listRecords(check, 'recents');
    assert.equal(records.length, 0, 'nothing written to _library/recents in the library folder');
    const cache = createCacheTable({ ...fake });
    const cached = await cache.getKv('recents');
    assert.deepEqual(cached.map((e) => e.path), [T, T2]);
    cache.close();
});

test('two call sites for one open write once (the same path within a few seconds)', async () => {
    resetRecentDedupe();
    const { lib } = await library();
    assert.ok(await recordPathOpen({ librarySongId: T }, lib, 100));
    assert.equal(await recordPathOpen({ librarySongId: T }, lib, 600), null);
    assert.ok(await recordPathOpen({ librarySongId: T }, lib, 5000));
});

test('an old record id is not a path: never recorded in the folder library', async () => {
    resetRecentDedupe();
    const { lib } = await library();
    assert.equal(await recordPathOpen({ librarySongId: 'song_123' }, lib), null);
    assert.deepEqual(await lib.readRecents(), []);
});

test('only the last 15 opens are kept', async () => {
    const { lib } = await library();
    for (let i = 0; i < 20; i++) await lib.recordOpen(`Band/Album/S${i}`);
    assert.equal((await lib.readRecents()).length, 15);
});

test('the Recents view reads from cache and migrates legacy _library/recents once without writing back to the library folder', async () => {
    resetRecentDedupe();
    const { lib, fake } = await library();
    const other = createIndexedDbStore(fake); await other.open({ create: true });
    await recordOpen(other, 'laptop', { path: T2, sha256: null }, { now: 5000 });
    await recordOpen(other, 'laptop', { path: T, sha256: null }, { now: 1000 });
    markFolderLibraryStale();
    await recordPathOpen({ path: T }, lib, Date.now());
    const list = await folderRecents(15, lib);
    assert.deepEqual(list.map((r) => r.librarySongId), [T, T2]);
    const { records } = await listRecords(other, 'recents');
    assert.deepEqual(records.map((r) => r.doc.device), ['laptop'], 'this device wrote nothing to _library/recents');
    const rec = list[1];   // old record shape the view expects
    for (const k of ['id', 'name', 'fileName', 'tabId', 'songTitle', 'artist', 'album', 'openedAt', 'tunings', 'hiddenTunings', 'librarySongId']) assert.ok(k in rec, k);
    assert.equal(rec.songTitle, 'Other'); assert.equal(rec.artist, 'Band');
});

test('an entry whose song left the tree is skipped in the list and kept in the file', async () => {
    resetRecentDedupe();
    const { lib } = await library();
    await lib.recordOpen('Band/Album/Gone');
    await lib.recordOpen(T);
    markFolderLibraryStale();
    const list = await folderRecents(15, lib);
    assert.deepEqual(list.map((r) => r.librarySongId), [T]);
    assert.equal((await lib.readRecents()).length, 2);
});

test('the device name is made once, kept on this device and in no sync list', () => {
    const mem = new Map();
    const st = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
    const a = deviceName(st);
    assert.equal(deviceName(st), a);
    assert.equal(mem.get(FOLDER_LIBRARY_DEVICE_KEY), a);
    assert.ok(!src('backupRestore.js').includes(FOLDER_LIBRARY_DEVICE_KEY));
    assert.ok(!src('recordSync.js').includes(FOLDER_LIBRARY_DEVICE_KEY));
    assert.match(deviceName({ getItem() { throw new Error('x'); } }), /^d-/);
});
