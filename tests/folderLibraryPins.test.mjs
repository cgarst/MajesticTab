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
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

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

test('flag off: no cache answer (the caller reads the old device key), no read, no write', () => noLibrary(async () => {
    resetFolderPins();
    const { lib } = await library(false);
    assert.equal(folderPinnedArtists(lib), null);
    assert.equal(folderPinnedArtists(null), null);
    assert.equal(await toggleFolderArtistPin('Band', lib), null);
    assert.equal(await refreshFolderPins(lib), false);
    assert.equal(await lib.readPins(), null);
    assert.equal(await lib.pinArtist('Band', true), null);
}));

test('flag on: a toggle writes a pin record and answers its real state; unpin deletes it; the cache is the answer for the views', async () => {
    resetFolderPins();
    const { lib, fake } = await library();
    assert.deepEqual(await toggleFolderArtistPin('Band', lib), { pinned: true, ok: true });
    assert.deepEqual([...folderPinnedArtists(lib)], ['Band']);
    const check = createIndexedDbStore(fake); await check.open({ create: true });
    const { records } = await listRecords(check, 'pin');
    assert.deepEqual(records.map((r) => [r.doc.kind, r.doc.name]), [['artist', 'Band']]);
    assert.deepEqual((await lib.readPins()).artists, ['Band']);
    assert.deepEqual(await toggleFolderArtistPin('Band', lib), { pinned: false, ok: true });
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

test('a write that fails leaves the pin as it was, toasts, and says it failed so the caller does not toast success', async () => {
    resetFolderPins();
    const toasts = [];
    const lib = { enabled: true, pinArtist: async () => { throw new Error('disk full'); } };
    assert.deepEqual(await toggleFolderArtistPin('Band', lib, (m, t) => toasts.push([m, t])), { pinned: false, ok: false });
    assert.deepEqual([...folderPinnedArtists(lib)], []);
    assert.deepEqual(toasts, [[ARTIST_PIN_NOT_SAVED, 'error']]);
});

test('source patterns: the old device-key code follows its guards; the key is not synced or backed up by this change', () => {
    const ls = src('libraryStore.js');
    assert.match(ls, /export function getPinnedArtists\(\) \{\n\s+const folderPins = folderPinnedArtists\(\);[^\n]*\n\s+if \(folderPins\) return folderPins;\n\s+try \{\n\s+const raw = localStorage\.getItem\(PINNED_ARTISTS_STORAGE_KEY\);/);
    assert.match(ls, /export function toggleArtistPinned\(artistName\) \{\n\s+if \(!artistName\) return false;\n\s+const pinned = getPinnedArtists\(\);/);
    assert.match(ls, /export async function toggleArtistPinnedChecked\(artistName\) \{\n\s+const folder = await toggleFolderArtistPin\(artistName\);\n\s+return folder \|\| \{ pinned: toggleArtistPinned\(artistName\), ok: true \};/);
    // the callers toast only on success
    assert.match(src('libraryModal.js'), /const \{ pinned, ok \} = await toggleArtistPinnedChecked\(artistName\);\n\s+if \(ok\) showToast/);
    assert.match(src('libraryModal.js'), /const \{ pinned, ok \} = await togglePinSongChecked\(songId\);\n\s+if \(ok\) showToast/);
    assert.match(src('songPin.js'), /const \{ pinned, ok \} = await togglePinSongChecked\(file\.librarySongId\);\n\s+if \(ok\) showToast/);
    assert.doesNotMatch(src('folderLibraryPins.js').split('\n').filter((l) => !l.startsWith('//')).join('\n'), /localStorage|majestictab_pinned_artists/);
});

test('Classical tab composer and piece pins are _library/pins records (kind composer, piece) with the flag on; null with it off', async () => {
    const { folderClasstabPins, toggleFolderClasstabPin } = await import('../src/folderLibraryPins.js');
    resetFolderPins();
    await noLibrary(async () => {   // a device that keeps no library
        const off = (await library(false)).lib;
        assert.equal(folderClasstabPins(off), null);
        assert.equal(await toggleFolderClasstabPin('Bach', null, off), null);
        assert.equal(await off.pinKind({ kind: 'composer', name: 'Bach' }, true), null);
    });
    const { lib, fake } = await library();
    assert.deepEqual(await toggleFolderClasstabPin('Bach', null, lib), { pinned: true, ok: true });
    assert.deepEqual(await toggleFolderClasstabPin('Bach', 'Chaconne', lib), { pinned: true, ok: true });
    assert.deepEqual(folderClasstabPins(lib), { composers: ['Bach'], pieces: [{ composer: 'Bach', title: 'Chaconne' }] });
    const check = createIndexedDbStore(fake); await check.open({ create: true });
    const kinds = (await listRecords(check, 'pin')).records.map((r) => [r.doc.kind, r.doc.name, r.doc.composer ?? null]).sort();
    assert.deepEqual(kinds, [['composer', 'Bach', null], ['piece', 'Chaconne', 'Bach']]);
    // a pin made elsewhere arrives when the library is read, and artist pins are untouched
    resetFolderPins();
    await refreshFolderPins(lib);
    assert.deepEqual(folderClasstabPins(lib).composers, ['Bach']);
    assert.equal(folderPinnedArtists(lib).size, 0);
    // unpin with another spelling of the same letters (pins compare folded)
    assert.deepEqual(await toggleFolderClasstabPin('BACH', 'chaconne', lib), { pinned: false, ok: true });
    assert.deepEqual(await toggleFolderClasstabPin('bach', null, lib), { pinned: false, ok: true });
    assert.deepEqual((await listRecords(check, 'pin')).records, []);
    // a failed write leaves the pin as it was and toasts
    const toasts = [];
    const bad = { enabled: true, pinKind: async () => { throw new Error('x'); } };
    resetFolderPins();
    assert.deepEqual(await toggleFolderClasstabPin('Bach', null, bad, (m, t) => toasts.push([m, t])), { pinned: false, ok: false });
    assert.deepEqual(folderClasstabPins(bad).composers, []);
    assert.deepEqual(toasts, [[ARTIST_PIN_NOT_SAVED, 'error']]);
});

test('source patterns: Classical pins read the folder cache first, the device-key code follows; callers toast only on success', () => {
    const cp = src('classtab/pins.js');
    assert.match(cp, /function read\(\) \{\n\s+const folder = folderClasstabPins\(\);[^\n]*\n\s+if \(folder\) return folder;\n\s+try \{\n\s+const v = JSON\.parse\(localStorage\.getItem\(CLASSTAB_PINS_KEY\)/);
    assert.match(src('songPin.js'), /const \{ pinned, ok \} = await togglePiecePinChecked\(file\.artist, file\.songTitle\);\n\s+if \(ok\) showToast/);
    assert.match(src('classtab/classtabTool.js'), /await toggleComposerPinChecked\(c\.name\)/);
    assert.match(src('classtab/classtabTool.js'), /await togglePiecePinChecked\(composer\.name, piece\.title\)/);
});
