// Run with: node --test tests/folderLibraryRecentsEdit.test.mjs
// Library writes 2: Remove from Recents, Clear history and Undo with the flag on edit THIS device's own `_library/recents` file only.
// libraryModal.js is not importable in node: its guards are source patterns only; nothing here runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCacheTable } from '../src/folderLibrary.js';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { listRecords, mergeRecents } from '../src/storage/libraryRecords.js';
import { removeFolderRecent, clearFolderRecents, restoreFolderRecents, resetRecentDedupe } from '../src/folderLibraryRecents.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const T = 'Band/Album/Tune', T2 = 'Band/Album/Other';

async function setup(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('a'));
    await s.write(`${T2}/Other.gp5`, u8('b'));
    s.close();
    const c = createCacheTable({ ...fake });
    await c.putKv('recents', [{ path: T2, sha256: null, openedAt: 2000 }, { path: T, sha256: null, openedAt: 1000 }]);
    c.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack, deviceId: 'phone' });
    const cached = async () => { const t = createCacheTable({ ...fake }); const v = (await t.getKv('recents')) || []; t.close(); return v.map((e) => e.path); };
    const storeRecents = async () => { const t = createIndexedDbStore(fake); await t.open({}); const { records } = await listRecords(t, 'recents'); t.close?.(); return records; };
    return { lib, cached, storeRecents };
}

test('flag off: every edit answers null and touches nothing', () => noLibrary(async () => {
    const { lib, cached, storeRecents } = await setup(false);
    assert.equal(await removeFolderRecent(`${T}_recent`, lib), null);
    assert.equal(await clearFolderRecents(lib), null);
    assert.equal(await restoreFolderRecents([{ path: T, openedAt: 1 }], lib), null);
    assert.equal(await removeFolderRecent(`${T}_recent`, null), null);
    assert.deepEqual(await cached(), [T2, T]);
    assert.equal((await storeRecents()).length, 0);
}));

test('remove deletes the entry from cached recents only, and Undo restores it', async () => {
    resetRecentDedupe();
    const { lib, cached, storeRecents } = await setup();
    const out = await removeFolderRecent(`${T}_recent`, lib);
    assert.equal(out.entry.path, T);
    assert.equal(out.stillShown, false);
    assert.deepEqual(await cached(), [T2]);
    assert.equal((await storeRecents()).length, 0);
    await restoreFolderRecents([out.entry], lib);
    assert.deepEqual(await cached(), [T2, T]);
});

test('removing an unlisted item leaves cached recents unchanged', async () => {
    const { lib, cached } = await setup();
    const t3 = await removeFolderRecent('Nowhere/Else_recent', lib);
    assert.equal(t3.entry, null);
    assert.equal(t3.stillShown, false);
    assert.deepEqual(await cached(), [T2, T]);
});

test('clear empties cached recents; Undo puts the entries back; nothing is created when empty', async () => {
    const { lib, cached, storeRecents } = await setup();
    const out = await clearFolderRecents(lib);
    assert.equal(out.entries.length, 2);
    assert.equal(out.stillShown, false);
    assert.deepEqual(await cached(), []);
    assert.equal((await storeRecents()).length, 0);
    await restoreFolderRecents(out.entries, lib);
    assert.deepEqual(await cached(), [T2, T]);
    // a fresh library with no cached recents: nothing is created
    const fresh = createFolderLibrary({ storage: flag(true), ...createFakeIndexedDb(), readPack: noPack, deviceId: 'new' });
    assert.deepEqual(await fresh.clearRecents(), null);
    assert.equal(await fresh.removeRecent(T), null);
});

test('a removal survives a conflict merge unless the other writer opened the path again', () => {
    const base = { entries: [{ path: 'a', openedAt: 1 }, { path: 'b', openedAt: 2 }] };
    const ours = { entries: [{ path: 'b', openedAt: 2 }] };
    assert.deepEqual(mergeRecents(base, ours, { ...base }).entries.map((e) => e.path), ['b']);
    const theirs = { entries: [{ path: 'a', openedAt: 9 }, { path: 'b', openedAt: 2 }] };
    assert.deepEqual(mergeRecents(base, ours, theirs).entries.map((e) => e.path), ['a', 'b']);
    // an open merged as before: both devices' new entries are kept
    assert.deepEqual(mergeRecents(base, { entries: [{ path: 'c', openedAt: 5 }, ...base.entries] }, { entries: [{ path: 'd', openedAt: 6 }, ...base.entries] }).entries.map((e) => e.path), ['d', 'c', 'b', 'a']);
});
