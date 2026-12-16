// Run with: node --test tests/folderLibraryTabMeta.test.mjs
// "Reload tab metadata" reads the library again once for all the songs it changes, and only the first read of a session asks to be announced (the phone's notification).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary as createFolderLibrary, cliNativeRead } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);

test('writes made without a reread are read once afterwards, and that read is not announced', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Band/Album/One/One.gp5', u8('score a'));
    await s.write('Band/Album/Two/Two.gp5', u8('score b'));
    s.close();
    let active = null;
    const announced = [];
    const read = cliNativeRead(() => active);
    const lib = createFolderLibrary({
        storage: { getItem: () => null }, ...fake,
        createStore: () => (active = createIndexedDbStore(fake)),
        nativeRead: (place, state, known, onEvent, options) => { announced.push(options.announce); return read(place, state, known, onEvent); },
    });
    await lib.refresh();
    assert.deepEqual(announced, [true]);
    for (const v of lib.listSongs()) assert.equal((await lib.setTabDetails(v.path, { tabId: v.scores[0].sha256, details: { tuning: 'E A D G B E' } }, { reread: false })).ok, true);
    assert.equal(announced.length, 1);
    await lib.refresh({ fresh: true });
    assert.deepEqual(announced, [true, false]);
    assert.deepEqual(lib.listSongs().map((v) => v.scores[0].meta?.tuning), ['E A D G B E', 'E A D G B E']);
});
