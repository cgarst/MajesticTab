// Run with: node --test tests/folderLibraryRecentsEdit.test.mjs
// Library writes 2: Remove from Recents, Clear history and Undo with the flag on edit THIS device's own `_library/recents` file only.
// libraryModal.js is not importable in node: its guards are source patterns only; nothing here runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { recordOpen, listRecords, mergeRecents } from '../src/storage/libraryRecords.js';
import { removeFolderRecent, clearFolderRecents, restoreFolderRecents, resetRecentDedupe } from '../src/folderLibraryRecents.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const T = 'Band/Album/Tune', T2 = 'Band/Album/Other';

async function setup(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('a'));
    await s.write(`${T2}/Other.gp5`, u8('b'));
    // another device's file, written before this device does anything
    await recordOpen(s, 'tablet', { path: T2, sha256: null }, { now: 500 });
    await recordOpen(s, 'phone', { path: T, sha256: null }, { now: 1000 });
    await recordOpen(s, 'phone', { path: T2, sha256: null }, { now: 2000 });
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack, deviceId: 'phone' });
    const files = async () => { const c = createIndexedDbStore(fake); await c.open({}); const { records } = await listRecords(c, 'recents'); c.close?.(); return Object.fromEntries(records.map((r) => [r.doc.device, r.doc.entries.map((e) => e.path)])); };
    return { lib, files };
}

test('flag off: every edit answers null and touches nothing', () => noLibrary(async () => {
    const { lib, files } = await setup(false);
    assert.equal(await removeFolderRecent(`${T}_recent`, lib), null);
    assert.equal(await clearFolderRecents(lib), null);
    assert.equal(await restoreFolderRecents([{ path: T, openedAt: 1 }], lib), null);
    assert.equal(await removeFolderRecent(`${T}_recent`, null), null);
    assert.deepEqual(await files(), { tablet: [T2], phone: [T2, T] });
}));

test('remove deletes the entry from this device file only, and Undo restores it', async () => {
    resetRecentDedupe();
    const { lib, files } = await setup();
    const out = await removeFolderRecent(`${T}_recent`, lib);
    assert.equal(out.entry.path, T);
    assert.equal(out.stillShown, false);
    assert.deepEqual(await files(), { tablet: [T2], phone: [T2] });
    await restoreFolderRecents([out.entry], lib);
    assert.deepEqual((await files()).phone, [T2, T]);
});

test('an item that another device also lists keeps showing; the other file is never edited', async () => {
    const { lib, files } = await setup();
    const out = await removeFolderRecent(`${T2}_recent`, lib);
    assert.equal(out.stillShown, true, 'the tablet file still lists it');
    assert.deepEqual(await files(), { tablet: [T2], phone: [T] });
    // an item only another device holds: nothing of this device changes
    const t3 = await removeFolderRecent('Nowhere/Else_recent', lib);
    assert.equal(t3.entry, null);
});

test('clear empties this device file only; Undo puts the entries back; no file is created', async () => {
    const { lib, files } = await setup();
    const out = await clearFolderRecents(lib);
    assert.equal(out.entries.length, 2);
    assert.equal(out.stillShown, true);
    assert.deepEqual(await files(), { tablet: [T2], phone: [] });
    await restoreFolderRecents(out.entries, lib);
    assert.deepEqual((await files()).phone, [T2, T]);
    // a device with no file: nothing is created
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

test('hooks: the Recents edit controls try the folder edit first, the old calls follow', () => {
    const lm = src('libraryModal.js');
    assert.match(lm, /const folderOut = await removeFolderRecent\(id\)[\s\S]*?const removed = await getRecentItem\(id\);\n\s+await deleteRecentItem\(id\);/);
    assert.match(lm, /const folderOut = await clearFolderRecents\(\)[\s\S]*?await clearRecents\(\);\n\s+isRecentsEditMode = false;/);
    assert.doesNotMatch(src('folderLibraryRecents.js'), /libraryStore|fileStore|localStorage/);
});
