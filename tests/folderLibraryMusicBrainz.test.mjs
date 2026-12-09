// Run with: node --test tests/folderLibraryMusicBrainz.test.mjs
// MusicBrainz for folder songs with an injected lookup (no network). Years and ids are filled into song.json, never replaced; the cover is derived from the release group;
// a placeholder album moves only through a clean enrichMove plan. libraryStore.js cannot be imported in node: its hook is checked by a source pattern. Not run in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson, readSongJson } from '../src/storage/songJson.js';
import { enrichFolderSong, reloadFolderLibraryMetadata, coverUrlOf, needsMusicBrainz, isPlaceholderAlbum } from '../src/folderLibraryMusicBrainz.js';
import { viewToSong } from '../src/folderLibrarySongs.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const noPack = async () => { throw new Error('no pack'); };
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const REC = '11111111-1111-4111-8111-111111111111', ART = '22222222-2222-4222-8222-222222222222', RG = '33333333-3333-4333-8333-333333333333';
const T = 'Band/Album/Tune', U = 'Band/Unknown Album/Loose', U2 = 'Band/Unknown Album/Other', TAKEN = 'Band/Real Album/Loose';

async function library(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    for (const p of [T, U, U2, TAKEN]) await s.write(`${p}/x.gp5`, u8(`score ${p}`));
    await saveSongJson(s, T, { base: null, next: { ...newSongJson(), song: { year: 1999 } } });
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack });
    if (on) await lib.refresh();
    return lib;
}
const found = (title, over = {}) => ({ title, artist: 'Band', album: 'Real Album', year: 2001, recordingMbid: REC, artistMbid: ART, albumMbid: RG, ...over });

test('fills the year and ids into song.json and never replaces a year that is there', async () => {
    const lib = await library();
    const calls = [];
    const r = await enrichFolderSong(T, { lib, lookup: async (i, o) => { calls.push([i, o]); return found('Tune', { album: 'Album', trackNumber: 4, length: 245, mediumNumber: 2 }); } });
    assert.equal(r.status, 'filled'); assert.equal(r.year, false); assert.deepEqual(r.ids.sort(), ['artist', 'recording', 'releaseGroup']);
    assert.deepEqual([r.trackNumber, r.length, r.disc], [true, true, true]);
    const view = lib.getSong(T);
    assert.equal(view.year, 1999); assert.equal(view.ids.musicbrainz.releaseGroup, RG);
    assert.deepEqual([view.trackNumber, view.length, view.disc], [4, 245, 2], 'track, length (seconds) and disc filled into song.json');
    assert.deepEqual([viewToSong(view).length, viewToSong(view).mediumNumber], [245, 2], 'and listed as the old library listed them');
    assert.equal(calls[0][1].allowTextFallback, true);
    // second run: ids, year, track and length are there: nothing to do, no lookup
    assert.equal((await enrichFolderSong(T, { lib, lookup: async () => { throw new Error('no lookup'); } })).status, 'skipped');
});

test('a track number from another album is not taken; the song\u2019s own tracklist is asked when its release group is known', async () => {
    const lib = await library();
    await enrichFolderSong(T, { lib, lookup: async () => found('Tune', { trackNumber: 9, mediumNumber: 2 }) });
    assert.deepEqual([lib.getSong(T).trackNumber, lib.getSong(T).disc ?? null], [null, null]);
    // the song now has the release group RG; an answer for another one sends a second lookup to RG's tracklist
    const other = '44444444-4444-4444-8444-444444444444';
    const calls = [];
    await enrichFolderSong(T, { lib, lookup: async (i) => { calls.push(i); return calls.length === 1 ? found('Tune', { albumMbid: other, trackNumber: 9 }) : found('Tune', { album: 'Album', trackNumber: 3 }); } });
    assert.equal(calls[1].albumMbid, RG);
    assert.equal(calls[1].recordingMbid, undefined);
    assert.equal(lib.getSong(T).trackNumber, 3);
});

test('the year is filled when blank', async () => {
    const lib = await library();
    const r = await enrichFolderSong(U2, { lib, lookup: async () => found('Other') });
    assert.equal(r.year, true); assert.equal(lib.getSong(U2).year, 2001);
});

test('an answer that names another song is dropped; a lookup error is reported', async () => {
    const lib = await library();
    assert.equal((await enrichFolderSong(U, { lib, lookup: async () => found('Something else') })).status, 'skipped');
    assert.equal(lib.getSong(U).year, null);
    assert.equal((await enrichFolderSong(U, { lib, lookup: async () => { throw new Error('offline'); } })).status, 'error');
});

test('a placeholder album moves to the real one only with move on and a clean plan; a taken name changes nothing but the fill', async () => {
    const lib = await library();
    const r = await enrichFolderSong(U2, { lib, move: true, lookup: async () => found('Other') });
    assert.equal(r.status, 'moved'); assert.equal(r.to, 'Band/Real Album/Other');
    assert.ok(lib.getSong('Band/Real Album/Other')); assert.equal(lib.getSong(U2), null);
    assert.equal(lib.getSong('Band/Real Album/Other').year, 2001, 'song.json moved with the folder');
    const blocked = await enrichFolderSong(U, { lib, move: true, lookup: async () => found('Loose') });
    assert.equal(blocked.status, 'not-moved'); assert.ok(blocked.problems.length); assert.ok(lib.getSong(U), 'the song stayed');
    const noMove = await enrichFolderSong(U, { lib, lookup: async () => found('Loose') });
    assert.notEqual(noMove.status, 'moved');
});

test('flag off and books: nothing happens', () => noLibrary(async () => {
    assert.equal(await enrichFolderSong(T, { lib: await library(false), lookup: async () => found('Tune') }), null);
    assert.equal(await reloadFolderLibraryMetadata({ lib: await library(false) }), null);
    assert.equal(needsMusicBrainz({ kind: 'book', path: 'a/b/c', title: 't', artist: 'a' }), false);
    assert.equal(needsMusicBrainz({ kind: 'song', path: 'Custom Music/x', title: 't', artist: 'Custom Music' }), false);
}));

test('the reload counts what was filled, moves only when not fill-only, and stops on abort', async () => {
    const lib = await library();
    const lookup = async (i) => found(i.title);
    const fill = await reloadFolderLibraryMetadata({ lib, fillOnly: true, lookup });
    assert.equal(fill.movedSongs, 0); assert.ok(fill.addedYears >= 2); assert.equal(fill.errors.length, 0);
    assert.ok(lib.getSong(U2), 'fill-only moved nothing');
    const full = await reloadFolderLibraryMetadata({ lib, lookup });
    assert.equal(full.movedSongs, 1, 'the one with a free target moved; the taken one is reported');
    assert.equal(full.moved.length, 1, 'each moved song is listed for the result');
    assert.match(full.moved[0].to, /^Band\/Real Album\//);
    assert.ok(full.errors.some((e) => /not moved/.test(e)));
    const ctl = new AbortController(); ctl.abort();
    assert.equal((await reloadFolderLibraryMetadata({ lib, signal: ctl.signal, lookup })).updatedSongs, 0);
});

test('the cover is derived from the ids (device-local art cache), and rows carry it', async () => {
    assert.match(coverUrlOf({ musicbrainz: { releaseGroup: RG } }), new RegExp(`release-group/${RG}/front-250`));
    assert.equal(coverUrlOf(null), null);
    const song = viewToSong({ path: T, title: 'Tune', artist: 'Band', album: 'Album', ids: { musicbrainz: { releaseGroup: RG } }, scores: [] }, []);
    assert.match(song.coverUrl, /coverartarchive/); assert.equal(song.albumMbid, null);
    assert.equal(viewToSong({ path: T, title: 'Tune', artist: 'Band', album: 'Album', scores: [] }, []).coverUrl, null);
    assert.equal(isPlaceholderAlbum('Unknown Album'), true); assert.equal(isPlaceholderAlbum('Real Album'), false);
});

test('writes go only to song.json: fill-only, bad ids refused, other ids kept', async () => {
    const lib = await library();
    assert.deepEqual((await lib.setSongMusicBrainz(T, { year: 1900, ids: { recording: 'nope' } })).ok, false);
    await lib.setSongMusicBrainz(T, { ids: { release: '44444444-4444-4444-8444-444444444444' } });
    const out = await lib.setSongMusicBrainz(T, { year: 1900, ids: { recording: REC } });
    assert.equal(out.wrote.year, false); assert.deepEqual(out.wrote.ids, ['recording']);
    assert.equal(lib.getSong(T).ids.musicbrainz.release, '44444444-4444-4444-8444-444444444444');
});
