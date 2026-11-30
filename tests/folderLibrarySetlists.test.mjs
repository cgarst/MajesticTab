// Run with: node --test tests/folderLibrarySetlists.test.mjs
// Library writes 2: with the flag on the setlist store, picker and player read and write `_library/setlists` records. Real folder library over a fake IndexedDB for the
// records; the UI files (setlistUi.js, setlistPlayer.js) are not importable in node, so they are checked by source patterns. Nothing here runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { listRecords, recordPath, setlistFileStem } from '../src/storage/libraryRecords.js';
import * as sl from '../src/folderLibrarySetlists.js';
import * as source from '../src/setlistSource.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const H = 'a'.repeat(64);

const library = (on = true, fake = createFakeIndexedDb()) => ({ fake, lib: createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack, deviceId: 'd1' }) });

test('flag off: no setlist record is read or written, the library store is not opened', () => noLibrary(async () => {
    const { lib, fake } = library(false);
    assert.equal(await lib.readSetlists(), null);
    assert.equal(await lib.saveSetlist('x', () => {}), null);
    assert.equal(await lib.deleteSetlist('x'), null);
    assert.equal(fake.indexedDB.databases ? (await fake.indexedDB.databases?.())?.length ?? 0 : 0, 0);
}));

test('flag on: create, add (entries are { id, path, sha256 }), move, remove, rename and delete go to _library/setlists', async () => {
    const { lib, fake } = library();
    const made = await sl.createSetlist(lib, '  Friday  ');
    assert.equal(made.name, 'Friday'); assert.deepEqual(made.items, []);
    await sl.addToSetlist(lib, made.id, 'Band/Album/One', H);
    await sl.addToSetlist(lib, made.id, 'Band/Album/Two', null);
    await sl.addManyToSetlist(lib, made.id, [{ songId: 'Band/Album/Three', tabId: H }, { songId: '' }]);
    let got = await sl.getSetlist(lib, made.id);
    assert.deepEqual(got.items.map((i) => [i.songId, i.tabId]), [['Band/Album/One', H], ['Band/Album/Two', null], ['Band/Album/Three', H]]);
    assert.ok(got.items.every((i) => typeof i.id === 'string' && i.id));
    const check = createIndexedDbStore(fake); await check.open({ create: true });
    const { records } = await listRecords(check, 'setlist');
    assert.equal(records.length, 1);
    assert.equal(records[0].path, recordPath('setlist', setlistFileStem(made.id)));
    assert.deepEqual(Object.keys(records[0].doc.entries[0]).sort(), ['id', 'path', 'sha256']);
    await sl.moveSetlistItem(lib, made.id, got.items[2].id, -1);
    got = await sl.getSetlist(lib, made.id);
    assert.deepEqual(got.items.map((i) => i.songId.slice(-3)), ['One', 'ree', 'Two']);
    await sl.moveSetlistItem(lib, made.id, got.items[0].id, -1);   // already first: unchanged
    await sl.removeFromSetlist(lib, made.id, got.items[1].id);
    await sl.renameSetlist(lib, made.id, 'Saturday');
    got = await sl.getSetlist(lib, made.id);
    assert.equal(got.name, 'Saturday'); assert.equal(got.items.length, 2);
    assert.equal(await sl.renameSetlist(lib, made.id, '   '), null);
    assert.equal(await sl.addToSetlist(lib, 'missing', 'Band/Album/One', H), null);
    assert.equal(await sl.renameSetlist(lib, 'missing', 'x'), null);
    await sl.deleteSetlist(lib, made.id);
    assert.deepEqual(await sl.getAllSetlists(lib), []);
});

test('two devices adding to one setlist merge entry by entry', async () => {
    const fake = createFakeIndexedDb();
    const a = library(true, fake).lib, b = library(true, fake).lib;
    const made = await sl.createSetlist(a, 'Shared');
    await b.readSetlists();   // both devices have the store open (see overnight/library-writes.md: a write that lands between another writer's read and its version check is not caught by readFormatFile)
    await Promise.all([sl.addToSetlist(a, made.id, 'Band/Album/A', H), sl.addToSetlist(b, made.id, 'Band/Album/B', H)]);
    const got = await sl.getSetlist(a, made.id);
    assert.deepEqual(got.items.map((i) => i.songId).sort(), ['Band/Album/A', 'Band/Album/B']);
});

test('the old setlists are hidden: a record the old store holds is not listed, and nothing is written to it', async () => {
    const { lib } = library();
    assert.deepEqual(await sl.getAllSetlists(lib), []);
    assert.doesNotMatch(src('folderLibrarySetlists.js'), /^import .*(setlistStore|fileStore|libraryStore)|localStorage/m);
});

test('setlistSource: flag on goes to the folder library, flag off is the old store call', async () => {
    const calls = [];
    const stub = { enabled: true, readSetlists: async () => { calls.push('read'); return []; } };
    globalThis.majesticFolderLibrary = stub;
    try {
        assert.deepEqual(await source.getAllSetlists(), []);
        assert.deepEqual(calls, ['read']);
        stub.enabled = false;
        await assert.rejects(source.getAllSetlists());   // the old store (IndexedDB, absent in node) is reached, the folder library is not
        assert.deepEqual(calls, ['read']);
        delete globalThis.majesticFolderLibrary;
        await assert.rejects(source.getSetlist('x'));
    } finally { delete globalThis.majesticFolderLibrary; }
});

test('source patterns: the list, picker and player read through setlistSource; the old store file and the backup path are unchanged', () => {
    const ui = src('setlistUi.js');
    assert.match(ui, /\} from '\.\/setlistSource\.js';/);
    assert.match(ui, /songById as getSongById, allSongs as getAllSongs, recents as getRecents/);
    assert.doesNotMatch(ui, /from '\.\/setlistStore\.js'/);
    assert.match(src('setlistPlayer.js'), /import \{ getSetlist \} from '\.\/setlistSource\.js';/);
    assert.match(src('libraryStore.js'), /import \{ getAllSetlists, clearAllSetlists, importSetlists, putSetlistRecord, deleteSetlist \} from '\.\/setlistStore\.js';/);   // backup stays on the old store: folder setlists never reach library.json
    const s = src('setlistSource.js');
    for (const name of ['getAllSetlists', 'getSetlist', 'createSetlist', 'renameSetlist', 'deleteSetlist', 'addToSetlist', 'addManyToSetlist', 'removeFromSetlist', 'moveSetlistItem']) {
        assert.match(s, new RegExp(`export const ${name} = \\(\\.\\.\\.a\\) => \\{ const l = on\\(\\); return l \\? folder\\.${name}\\(l, \\.\\.\\.a\\) : legacy\\.${name}\\(\\.\\.\\.a\\); \\};`));
    }
});

test('deleting a setlist writes a tombstone for its id; an out-of-date copy of the file stays hidden and cannot be edited back', async () => {
    const { listRecords: lr } = await import('../src/storage/libraryRecords.js');
    const { readTombstones } = await import('../src/storage/libraryTombstones.js');
    const { setlistTombstonePath } = await import('../src/folderLibrary.js');
    const fake = createFakeIndexedDb();
    const a = library(true, fake).lib, b = library(true, fake).lib;
    const made = await sl.createSetlist(a, 'Doomed');
    await sl.addToSetlist(a, made.id, 'Band/Album/One', H);
    const st = createIndexedDbStore(fake); await st.open({ create: true });
    const copy = (await lr(st, 'setlist')).records[0];          // what an out-of-date device still holds
    const bytes = await st.read(copy.path);
    await sl.deleteSetlist(a, made.id);
    const tombs = (await readTombstones(st)).docs;
    assert.deepEqual(tombs.map((t) => t.path), [setlistTombstonePath(made.id)]);
    assert.ok(tombs[0].deletedAt >= made.createdAt);
    assert.deepEqual(await sl.getAllSetlists(a), []);
    // the old copy arrives again (a stale device uploads it): both devices keep ignoring it
    await st.write(copy.path, bytes);
    assert.deepEqual(await sl.getAllSetlists(a), []);
    assert.deepEqual(await sl.getAllSetlists(b), []);
    // and an edit through the library does not re-create or revive it
    assert.equal(await b.saveSetlist(made.id, (d) => { d.name = 'Back'; }), null);
    assert.equal(await sl.addToSetlist(b, made.id, 'Band/Album/Two', H), null);
    // another setlist is not affected
    const keep = await sl.createSetlist(a, 'Keep');
    assert.equal((await sl.getAllSetlists(a)).length, 1);
    assert.equal(keep.name, 'Keep');
});
