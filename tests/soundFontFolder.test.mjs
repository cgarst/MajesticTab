// Run with: node --test tests/soundFontFolder.test.mjs
// SoundFonts in the folder library (soundFontStore.js, decided 2026-11-30): with the library on they are its files in `_library/soundfonts/`; a font
// still in this device's old store is moved there once, and Remove the old library can then delete the old database whole.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { createMemoryStore } from '../src/storage/memoryStore.js';

const fake = createFakeIndexedDb();
globalThis.indexedDB = fake.indexedDB;
globalThis.IDBKeyRange = fake.IDBKeyRange;
const ls = new Map();
globalThis.localStorage = { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) };
const sf = await import('../src/soundFontStore.js');
const { deleteMainDatabase } = await import('../src/fileStore.js');

const font = (fill, n = 2000) => { const b = new Uint8Array(n); b.fill(fill.charCodeAt(0)); b.set(new TextEncoder().encode('RIFF'), 0); b.set(new TextEncoder().encode('sfbk'), 8); return b; };
const fileOf = (name, bytes) => ({ name, arrayBuffer: async () => bytes.buffer.slice(0) });

test('with the folder library on, Remove the old library moves the old store\'s fonts into the folder; list, read, add and remove work on the folder; the old database can then go', async () => {
    // before the library: a font in the old store
    globalThis.majesticFolderLibrary = undefined;
    const old = await sf.addSoundFont(fileOf('Piano.sf2', font('p')));
    assert.equal((await sf.listSoundFonts()).length, 1);

    // the folder library on: everything reads the folder; the old font moves into it (same id) only when the old library is removed
    const store = createMemoryStore(); await store.open({ create: true });
    globalThis.majesticFolderLibrary = { enabled: true, storeContext: async () => ({ store }) };
    assert.deepEqual(await sf.listSoundFonts(), []);
    await sf.moveOldFontsOnce(store);
    const listed = await sf.listSoundFonts();
    assert.deepEqual(listed.map((f) => [f.id, f.name, f.size]), [[old.id, 'Piano.sf2', 2000]]);
    assert.ok(await store.stat(`_library/soundfonts/${old.id}.sf2`) && await store.stat(`_library/soundfonts/${old.id}.json`));
    assert.deepEqual([...new Uint8Array(await sf.getSoundFontData(old.id))], [...font('p')]);

    const added = await sf.addSoundFont(fileOf('Strings.sf3', font('s', 3000)));
    assert.ok(await store.stat(`_library/soundfonts/${added.id}.sf3`), 'a new font goes into the folder');
    assert.equal((await sf.listOldStoreFonts()).length, 1, 'and not into the old store');
    assert.deepEqual((await sf.listSoundFonts()).map((f) => f.name), ['Piano.sf2', 'Strings.sf3']);

    await sf.deleteSoundFont(added.id);
    assert.equal(await store.stat(`_library/soundfonts/${added.id}.sf3`), null);
    assert.deepEqual((await sf.listSoundFonts()).map((f) => f.name), ['Piano.sf2']);

    // the old database deleted: the fonts are still listed and read from the folder, and nothing makes the old database again
    assert.equal(await deleteMainDatabase(), true);
    assert.equal((await indexedDB.databases()).some((d) => d.name === 'majestictab_db'), false);
    assert.deepEqual((await sf.listSoundFonts()).map((f) => f.id), [old.id]);
    assert.deepEqual(await sf.listOldStoreFonts(), []);
    assert.equal((await indexedDB.databases()).some((d) => d.name === 'majestictab_db'), false, 'reading the fonts does not open the old database');
});
