// Run with: node --test tests/folderLibraryClasstabCopy.test.mjs
// The old Classical pins are copied once into `_library/pins` the first time the flag is on: create-only, device-local done marker, failure never breaks the library.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { folderClasstabPins, resetFolderPins } from '../src/folderLibraryPins.js';
import { copyOldClasstabPinsOnce, CLASSTAB_PINS_COPIED_KEY } from '../src/folderLibraryPinsCopy.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const OLD = JSON.stringify({ composers: ['Bach'], pieces: [{ composer: 'Bach', title: 'Prelude' }] });
const mk = (on, data = {}) => {
    const m = new Map(Object.entries(data));
    if (on) m.set(FOLDER_LIBRARY_FLAG_KEY, '1');
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k), m };
};
const lib = (st) => createFolderLibrary({ storage: st, ...createFakeIndexedDb(), readPack: async () => { throw new Error('no'); } });

test('first flag-on copies composers and pieces once, sets the marker, leaves the old key', async () => {
    resetFolderPins();
    const st = mk(true, { majestictab_classtab_pins: OLD }), l = lib(st);
    assert.equal(await copyOldClasstabPinsOnce(l, st), true);
    const p = await l.readPins();
    assert.deepEqual(p.composers, ['Bach']);
    assert.deepEqual(p.pieces, [{ composer: 'Bach', title: 'Prelude' }]);
    assert.ok(st.getItem(CLASSTAB_PINS_COPIED_KEY));
    assert.equal(st.getItem('majestictab_classtab_pins'), OLD);
    assert.deepEqual(folderClasstabPins(l).composers, ['Bach']);
    assert.equal(await copyOldClasstabPinsOnce(l, st), false, 'second run does nothing');
});

test('create-only: an existing pin record is not replaced, and unpinning later is not undone once the marker is set', async () => {
    resetFolderPins();
    const st = mk(true, { majestictab_classtab_pins: OLD }), l = lib(st);
    await l.pinKind({ kind: 'composer', name: 'Bach' }, true);
    const before = (await l.readPins()).composers.length;
    await copyOldClasstabPinsOnce(l, st);
    assert.equal((await l.readPins()).composers.length, before);
    await l.pinKind({ kind: 'composer', name: 'Bach' }, false);
    await copyOldClasstabPinsOnce(l, st);
    assert.deepEqual((await l.readPins()).composers, []);
});

test('flag off does nothing; nothing to copy sets the marker; a failing write leaves it unset and does not throw', async () => {
    await noLibrary(async () => {   // a device that keeps no library: nothing is copied
        const off = mk(false, { majestictab_classtab_pins: OLD });
        assert.equal(await copyOldClasstabPinsOnce(lib(off), off), false);
        assert.equal(off.getItem(CLASSTAB_PINS_COPIED_KEY), null);
    });
    const none = mk(true);
    await copyOldClasstabPinsOnce(lib(none), none);
    assert.ok(none.getItem(CLASSTAB_PINS_COPIED_KEY));
    const st = mk(true, { majestictab_classtab_pins: OLD });
    const bad = { enabled: true, copyClasstabPins: async () => { throw new Error('boom'); } };
    assert.equal(await copyOldClasstabPinsOnce(bad, st), false);
    assert.equal(st.getItem(CLASSTAB_PINS_COPIED_KEY), null);
});

test('source: the copy runs after a successful tree read and uses the migration planner', () => {
    assert.match(src('folderLibrarySongs.js'), /copyOldClasstabPinsOnce\(lib\)/);
    assert.match(src('folderLibrary.js'), /planRecordsMigration/);
});
