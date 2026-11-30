// Run with: node --test tests/folderLibraryResume.test.mjs
// Library writes 3: the resume position of a folder recent is device-local, keyed by path, in the existing device-local entry, not in the recents file.
// libraryStore.js is not importable in node: its guard is a source pattern only; nothing here runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { setDeviceLocalStorage, DEVICE_LOCAL_KEY } from '../src/folderLibraryPlayer.js';
import { saveFolderResume, readFolderResume } from '../src/folderLibraryResume.js';
import { recordPathOpen, folderRecents, resetRecentDedupe } from '../src/folderLibraryRecents.js';
import { listRecords } from '../src/storage/libraryRecords.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const T = 'Band/Album/Tune';
const mem = new Map();
const device = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };

test('a position is saved by path in the device-local entry, merged over the last one, and read back; no path means not a path song', () => {
    mem.clear(); setDeviceLocalStorage(device);
    assert.equal(saveFolderResume({ lastBar: 5, totalBars: 40 }, null), false, 'not a path song: the old record is used');
    assert.equal(saveFolderResume({ lastBar: 5, totalBars: 40 }, T), true);
    assert.equal(saveFolderResume({ lastBar: 9, positionUnit: 'page', scrollRatio: 0.5 }, T), true);
    assert.deepEqual(readFolderResume(T), { lastBar: 9, totalBars: 40, positionUnit: 'page', scrollRatio: 0.5 });
    saveFolderResume({ lastBar: 10, positionUnit: 'page', scrollRatio: null }, T);
    assert.equal(readFolderResume(T).scrollRatio, undefined);
    assert.equal(readFolderResume('Other/Song/X'), null);
    const entry = JSON.parse(mem.get(DEVICE_LOCAL_KEY));
    assert.deepEqual(Object.keys(entry), [`resume_${T}`], 'one existing device-local entry, nothing else written');
    setDeviceLocalStorage(null);
});

test('the Recents list carries this device position, and the recents file does not', async () => {
    mem.clear(); setDeviceLocalStorage(device); resetRecentDedupe();
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake); await s.open({ create: true }); await s.write(`${T}/Tune.gp5`, u8('a')); s.close();
    const noPack = async () => { throw new Error('no pack'); };
    const lib = createFolderLibrary({ storage: { getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY ? '1' : null) }, ...fake, readPack: noPack, deviceId: 'phone' });
    await recordPathOpen({ path: T }, lib, 1000);
    saveFolderResume({ lastBar: 7, totalBars: 30 }, T);
    const [first] = await folderRecents(15, lib);
    assert.equal(first.lastBar, 7);
    assert.equal(first.totalBars, 30);
    const c = createIndexedDbStore(fake); await c.open({});
    const { records } = await listRecords(c, 'recents');
    assert.deepEqual(Object.keys(records[0].doc.entries[0]).sort(), ['openedAt', 'path', 'sha256']);
    setDeviceLocalStorage(null);
});

test('hook: updateRecentPosition saves the folder position first, the old record update follows', () => {
    assert.match(src('libraryStore.js'), /if \(saveFolderResume\(\{ lastBar, totalBars, positionUnit, scrollRatio \}\)\) return;[^\n]*\n\s+if \(!lastBar && !totalBars\) return;\n\s+if \(!libraryHere\(\)\) return;[^\n]*\n\s+try \{\n\s+const db = await getDB\(\);/);
    assert.doesNotMatch(src('folderLibraryResume.js'), /BACKUP_SETTINGS_KEYS|recordOpen|localStorage/);
});
