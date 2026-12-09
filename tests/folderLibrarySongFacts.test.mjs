// Run with: node --test tests/folderLibrarySongFacts.test.mjs
// Edit song for a path song: track number and year are written to `song` in song.json (writeSongFacts, ifVersion) and read back by the merged view and the song record.
// Real folder library over a fake IndexedDB; the dialog is checked by source pattern (node cannot draw it). Not run in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { readSongJson, updateSongJson } from '../src/storage/songJson.js';
import { folderLibrarySongs, markFolderLibraryStale } from '../src/folderLibrarySongs.js';
import { parseFacts, factsChanged, FACTS_NOT_SAVED, FACTS_BAD_TRACK, FACTS_BAD_YEAR, FACTS_BAD_DISC } from '../src/pathMoveModel.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const T = 'Band/Album/Tune', B = 'Band/Album/Books/Fake Book';

async function library(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('score a'));
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack });
    if (on) await lib.refresh();
    return { lib, fake };
}
const readJson = async (fake, path) => { const s = createIndexedDbStore(fake); await s.open({}); return (await readSongJson(s, path))?.doc ?? null; };

test('flag off: setSongFacts answers null and writes nothing', async () => {
    const { lib, fake } = await library(false);
    assert.equal(await lib.setSongFacts(T, { trackNumber: 3, year: 1999 }), null);
    assert.equal(await readJson(fake, T), null);
});

test('flag on: track and year are written to song.json and read back in the song record', async () => {
    const { lib, fake } = await library();
    markFolderLibraryStale();
    const out = await lib.setSongFacts(T, { trackNumber: 3, year: 1999 });
    assert.deepEqual(out, { ok: true, trackNumber: 3, year: 1999 });
    assert.deepEqual((await readJson(fake, T)).song, { trackNumber: 3, year: 1999 });
    markFolderLibraryStale();
    const song = (await folderLibrarySongs(lib)).find((s) => s.id === T);
    assert.equal(song.trackNumber, 3);
    assert.equal(song.year, 1999);
});

test('null removes a value and an empty song object is removed; other song fields stay', async () => {
    const { lib, fake } = await library();
    await lib.setSongFacts(T, { trackNumber: 3, year: 1999 });
    await lib.setSongFacts(T, { trackNumber: null });
    assert.deepEqual((await readJson(fake, T)).song, { year: 1999 });
    await lib.setSongFacts(T, { year: null });
    assert.equal('song' in (await readJson(fake, T)), false);
    const s = createIndexedDbStore(fake); await s.open({ create: true });
    await updateSongJson(s, T, (d) => { d.song = { artist: 'Elsewhere' }; });
    await lib.refresh();
    await lib.setSongFacts(T, { year: 2001 });
    assert.deepEqual((await readJson(fake, T)).song, { artist: 'Elsewhere', year: 2001 });
});

test('CD number: written to song.json, a chosen disc 1 included, and read back in the song record', async () => {
    const { lib, fake } = await library();
    for (const disc of [2, 1]) {
        assert.equal((await lib.setSongFacts(T, { disc })).ok, true);
        assert.deepEqual((await readJson(fake, T)).song, { disc });
        markFolderLibraryStale();
        assert.equal((await folderLibrarySongs(lib)).find((s) => s.id === T).mediumNumber, disc);
    }
    assert.deepEqual(await lib.setSongFacts(T, { disc: 0 }), { ok: false, reason: 'bad-value' });
    assert.deepEqual(parseFacts({ disc: '2' }), { trackNumber: null, year: null, disc: 2 });
    assert.equal(parseFacts({ disc: '0' }).error, FACTS_BAD_DISC);
    assert.equal(factsChanged(parseFacts({ disc: '1' }), { mediumNumber: 1 }), false);
    assert.equal(factsChanged(parseFacts({ disc: '2' }), { mediumNumber: 1 }), true);
});

test('a value that is not a whole number in range is refused and nothing is written', async () => {
    const { lib, fake } = await library();
    for (const bad of [{ trackNumber: 0 }, { trackNumber: 1.5 }, { trackNumber: '3' }, { year: 99 }, { year: 5000 }]) {
        assert.deepEqual(await lib.setSongFacts(T, bad), { ok: false, reason: 'bad-value' });
    }
    assert.equal(await readJson(fake, T), null);
});

test('a change made elsewhere since the song opened is merged, not overwritten (ifVersion)', async () => {
    const { lib, fake } = await library();
    await lib.noteOpened(T);
    const other = createIndexedDbStore(fake); await other.open({ create: true });
    await updateSongJson(other, T, (d) => { d.song = { artist: 'Edited elsewhere' }; });
    assert.equal((await lib.setSongFacts(T, { trackNumber: 7 })).ok, true);
    const doc = await readJson(fake, T);
    assert.equal(doc.song.artist, 'Edited elsewhere');
    assert.equal(doc.song.trackNumber, 7);
});

test('a song.json this app cannot read is not replaced and the write throws (the dialog shows the failed-write status)', async () => {
    const { lib, fake } = await library();
    const s = createIndexedDbStore(fake); await s.open({ create: true });
    await s.write(`${T}/song.json`, u8('{"format":"majestictab_song","version":99,"tabs":{}}'));
    await lib.refresh();
    await assert.rejects(() => lib.setSongFacts(T, { trackNumber: 2 }));
    assert.match(new TextDecoder().decode(await s.read(`${T}/song.json`)), /"version":99/);
});

test('names: a title, artist or album that song.json already carries follows a rename; a name it does not carry is not added, track and year stay', async () => {
    const { lib, fake } = await library();
    const s = createIndexedDbStore(fake); await s.open({ create: true });
    await updateSongJson(s, T, (d) => { d.song = { title: 'Old', album: 'Old album', trackNumber: 2 }; });
    await lib.refresh();
    const out = await lib.setSongFacts(T, { names: { title: 'New', artist: 'Someone', album: 'New album' } });
    assert.equal(out.ok, true);
    assert.deepEqual((await readJson(fake, T)).song, { title: 'New', album: 'New album', trackNumber: 2 });
    assert.match(src('pathMoveDialog.js'), /hasSongJson === true/);
});

test('words: parseFacts and factsChanged', () => {
    assert.deepEqual(parseFacts({ track: ' 4 ', year: '1998' }), { trackNumber: 4, year: 1998 });
    assert.deepEqual(parseFacts({ track: '', year: '' }), { trackNumber: null, year: null });
    assert.equal(parseFacts({ track: '0' }).error, FACTS_BAD_TRACK);
    assert.equal(parseFacts({ track: 'a' }).error, FACTS_BAD_TRACK);
    assert.equal(parseFacts({ year: '98' }).error, FACTS_BAD_YEAR);
    assert.equal(parseFacts({ year: '0999' }).error, FACTS_BAD_YEAR);
    assert.equal(factsChanged({ trackNumber: 4, year: null }, { trackNumber: 4, year: null }), false);
    assert.equal(factsChanged({ trackNumber: 5, year: null }, { trackNumber: 4 }), true);
    for (const t of [FACTS_NOT_SAVED, FACTS_BAD_TRACK, FACTS_BAD_YEAR]) assert.ok(!t.includes('&'));
});

test('source patterns: the dialog writes facts first, plans again after, uses the failed-write toast', () => {
    const d = src('pathMoveDialog.js');
    assert.match(d, /lib\.setSongFacts\(songId, facts\)/);
    assert.match(d, /showToast\(FACTS_NOT_SAVED, 'error'\)/);
    assert.match(d, /if \(!\(await before\(\)\)\) \{ ui\.close\(\); return; \}\n\s+plan = await lib\.planMove\(from, to, \{ books \}\);/);
    assert.match(d, /if \(to === songId\)/);
});
