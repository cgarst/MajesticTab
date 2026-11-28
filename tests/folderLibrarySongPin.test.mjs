// Run with: node --test tests/folderLibrarySongPin.test.mjs
// Library writes 3: the song pin toggle writes `pinned: true` in the path song's song.json through updateSongJson (ifVersion), and the pinned list reads it back.
// Real folder library over a fake IndexedDB. libraryStore.js and songPin.js are not importable in node: source patterns for their guards. Not run in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { saveBookJson, newBookJson } from '../src/storage/bookJson.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { readSongJson, saveSongJson, newSongJson, updateSongJson } from '../src/storage/songJson.js';
import { folderLibrarySongs, markFolderLibraryStale, toggleFolderSongPin, PIN_NOT_SAVED } from '../src/folderLibrarySongs.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const T = 'Band/Album/Tune', U = 'Band/Album/Other', B = 'Band/Album/Books/Fake Book';

async function library(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('score a'));
    await s.write(`${U}/Other.gp5`, u8('score b'));
    await s.write(`${B}/fake.pdf`, u8('%PDF book'));
    await saveBookJson(s, B, { base: null, next: newBookJson() });
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack });
    if (on) await lib.refresh();
    return { lib, fake };
}
const readJson = async (fake, path) => { const s = createIndexedDbStore(fake); await s.open({}); return (await readSongJson(s, path))?.doc ?? null; };

test('flag off: the toggle answers null at once and nothing is read or written', () => noLibrary(async () => {
    const { lib } = await library(false);
    assert.equal(await toggleFolderSongPin(T, lib), null);
    assert.equal(await toggleFolderSongPin(T, null), null);
    assert.equal(await lib.setPinned(T, true), null);
    assert.equal(await toggleFolderSongPin('song_123', { enabled: true }), null);   // an old record id is never a path
}));

test('flag on: pin writes pinned: true into song.json, the pinned list reads it, unpin removes the key', async () => {
    const { lib, fake } = await library();
    markFolderLibraryStale();
    assert.equal((await folderLibrarySongs(lib)).filter((s) => s.pinned).length, 0);
    assert.equal(await toggleFolderSongPin(T, lib), true);
    assert.equal((await readJson(fake, T)).pinned, true);
    assert.deepEqual((await folderLibrarySongs(lib)).filter((s) => s.pinned).map((s) => s.id), [T]);
    assert.equal(await toggleFolderSongPin(T, lib), false);
    assert.equal('pinned' in (await readJson(fake, T)), false);
    assert.equal((await folderLibrarySongs(lib)).filter((s) => s.pinned).length, 0);
    assert.equal(await readJson(fake, U), null);   // another song was not touched
});

test('a change made elsewhere since the song opened is merged, not overwritten (ifVersion)', async () => {
    const { lib, fake } = await library();
    await lib.noteOpened(T);
    const other = createIndexedDbStore(fake); await other.open({ create: true });
    await updateSongJson(other, T, (d) => { d.song = { artist: 'Edited elsewhere' }; });
    assert.equal(await toggleFolderSongPin(T, lib), true);
    const doc = await readJson(fake, T);
    assert.equal(doc.pinned, true);
    assert.equal(doc.song.artist, 'Edited elsewhere');
});

test('a song.json this app cannot read is not replaced: the toast says so and the state is unchanged', async () => {
    const { lib, fake } = await library();
    const s = createIndexedDbStore(fake); await s.open({ create: true });
    await s.write(`${T}/song.json`, u8('{"format":"majestictab_song","version":99,"tabs":{}}'));
    await lib.refresh();
    const toasts = [];
    assert.equal(await toggleFolderSongPin(T, lib, (m, t) => toasts.push([m, t])), false);
    assert.deepEqual(toasts, [[PIN_NOT_SAVED, 'error']]);
    assert.match(new TextDecoder().decode(await s.read(`${T}/song.json`)), /"version":99/);
});

test('a book folder has no song.json and cannot be pinned', async () => {
    const { lib } = await library();
    const out = await lib.setPinned(B, true);
    assert.deepEqual(out, { ok: false, reason: 'not-a-song' });
    assert.equal(await toggleFolderSongPin(B, lib, () => {}), false);
});

test('source patterns: the old toggle follows its path guard; the Song menu reads a path song from the folder library', () => {
    assert.match(src('libraryStore.js'), /export async function togglePinSong\(songId\) \{\n\s+if \(pathLibrary\(songId\)\) return toggleFolderSongPin\(songId\);[^\n]*\n\s+const song = await getSongById\(songId\);\n\s+if \(!song\) return false;\n\s+song\.pinned = !Boolean\(song\.pinned\);\n\s+await saveSongToLibrary\(song\);/);
    assert.match(src('songPin.js'), /pathLibrary\(file\.librarySongId\) \? folderLibrarySong\(file\.librarySongId\) : await getSongById\(file\.librarySongId\)/);
    assert.doesNotMatch(src('folderLibrarySongs.js'), /saveSongToLibrary|getSongById|localStorage/);
});

test('the result form says ok only when the write was saved, so the callers toast success only then', async () => {
    const { toggleFolderSongPinResult } = await import('../src/folderLibrarySongs.js');
    const toasts = [];
    const bad = { enabled: true, getSong: () => ({ pinned: false }), setPinned: async () => { throw new Error('x'); } };
    assert.deepEqual(await toggleFolderSongPinResult('A/B/C', bad, (m, t) => toasts.push([m, t])), { pinned: false, ok: false });
    assert.deepEqual(toasts, [[PIN_NOT_SAVED, 'error']]);
    const good = { enabled: true, getSong: () => ({ pinned: false }), setPinned: async () => ({ ok: true, pinned: true }) };
    assert.deepEqual(await toggleFolderSongPinResult('A/B/C', good, () => assert.fail('no toast')), { pinned: true, ok: true });
    assert.equal(await toggleFolderSongPinResult('A/B/C', { enabled: false }), null);
});
