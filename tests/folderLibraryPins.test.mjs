// Run with: node --test tests/folderLibraryPins.test.mjs
// Library writes 4: with the flag on, pinned artists are `_library/pins` records instead of the device key. Real folder library over a fake IndexedDB; libraryStore.js is not
// importable in node, so its guards are source patterns. Nothing here runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { listRecords, pin } from '../src/storage/libraryRecords.js';
import { refreshFolderPins, folderPinnedArtists, toggleFolderArtistPin, resetFolderPins, ARTIST_PIN_NOT_SAVED } from '../src/folderLibraryPins.js';
import { folderLibrarySongs, markFolderLibraryStale } from '../src/folderLibrarySongs.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 30));

async function library(on = true, fake = createFakeIndexedDb()) {
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Band/Album/Tune/Tune.gp5', u8('a'));
    s.close();
    return { fake, lib: createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack }) };
}

test('flag off: no cache answer (the caller reads the old device key), no read, no write', async () => {
    resetFolderPins();
    const { lib } = await library(false);
    assert.equal(folderPinnedArtists(lib), null);
    assert.equal(folderPinnedArtists(null), null);
    assert.equal(toggleFolderArtistPin('Band', lib), null);
    assert.equal(await refreshFolderPins(lib), false);
    assert.equal(await lib.readPins(), null);
    assert.equal(await lib.pinArtist('Band', true), null);
});

test('flag on: a toggle answers at once and writes a pin record; unpin deletes it; the cache is the answer for the views', async () => {
    resetFolderPins();
    const { lib, fake } = await library();
    assert.equal(toggleFolderArtistPin('Band', lib), true);
    assert.deepEqual([...folderPinnedArtists(lib)], ['Band']);
    await tick();
    const check = createIndexedDbStore(fake); await check.open({ create: true });
    const { records } = await listRecords(check, 'pin');
    assert.deepEqual(records.map((r) => [r.doc.kind, r.doc.name]), [['artist', 'Band']]);
    assert.deepEqual((await lib.readPins()).artists, ['Band']);
    assert.equal(toggleFolderArtistPin('Band', lib), false);
    await tick();
    assert.deepEqual((await listRecords(check, 'pin')).records, []);
    assert.equal(folderPinnedArtists(lib).size, 0);
});

test('a pin made on another device arrives when the tree is read; the cache is never the old key when not loaded', async () => {
    resetFolderPins();
    const { lib, fake } = await library();
    assert.equal(folderPinnedArtists(lib).size, 0);   // flag on and nothing loaded yet: empty, not null
    const other = createIndexedDbStore(fake); await other.open({ create: true });
    await pin(other, { kind: 'artist', name: 'Elsewhere' });
    markFolderLibraryStale();
    await folderLibrarySongs(lib);
    assert.deepEqual([...folderPinnedArtists(lib)], ['Elsewhere']);
});

test('a write that fails puts the pin back and shows the toast', async () => {
    resetFolderPins();
    const toasts = [];
    const lib = { enabled: true, pinArtist: async () => { throw new Error('disk full'); } };
    assert.equal(toggleFolderArtistPin('Band', lib, (m, t) => toasts.push([m, t])), true);
    await tick();
    assert.deepEqual([...folderPinnedArtists(lib)], []);
    assert.deepEqual(toasts, [[ARTIST_PIN_NOT_SAVED, 'error']]);
});

test('source patterns: the old device-key code follows its guards; the key is not synced or backed up by this change', () => {
    const ls = src('libraryStore.js');
    assert.match(ls, /export function getPinnedArtists\(\) \{\n\s+const folderPins = folderPinnedArtists\(\);[^\n]*\n\s+if \(folderPins\) return folderPins;\n\s+try \{\n\s+const raw = localStorage\.getItem\(PINNED_ARTISTS_STORAGE_KEY\);/);
    assert.match(ls, /export function toggleArtistPinned\(artistName\) \{\n\s+if \(!artistName\) return false;\n\s+const folderPinned = toggleFolderArtistPin\(artistName\);[^\n]*\n\s+if \(folderPinned !== null\) return folderPinned;\n\s+const pinned = getPinnedArtists\(\);/);
    assert.doesNotMatch(src('folderLibraryPins.js').split('\n').filter((l) => !l.startsWith('//')).join('\n'), /localStorage|majestictab_pinned_artists/);
});
