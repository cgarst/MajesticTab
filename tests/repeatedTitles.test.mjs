import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { markRepeatedTitles, assignRepeatedTracks } from '../src/repeatedTitles.js';
import { songFolderFor } from '../src/storage/songFolderAdd.js';

const tracks = () => markRepeatedTitles([
    { title: 'Intro', trackNumber: 1, mediumNumber: 1, recordingMbid: 'r1' },
    { title: 'Other', trackNumber: 2, mediumNumber: 1, recordingMbid: 'r2' },
    { title: 'Intro', trackNumber: 1, mediumNumber: 2, recordingMbid: 'r3' },
]);
const where = { artist: 'A', album: 'B' };
const song = (extra) => ({ title: 'Intro', artist: 'A', album: 'B', recordingMbid: null, trackNumber: null, mediumNumber: 1, ...extra });

test('only a title the album lists twice is marked', () => {
    assert.deepEqual(tracks().map((t) => t.repeatedTitle), [true, false, true]);
});

test('each library song of a repeated title goes to one track, by recording, then by place', () => {
    const list = tracks();
    const second = song({ recordingMbid: 'r3' });
    let got = assignRepeatedTracks(list, [second], where);
    assert.equal(got.get(list[2]), second);
    assert.equal(got.has(list[0]), false);
    const placed = song({ mediumNumber: 2, trackNumber: 1 });
    got = assignRepeatedTracks(list, [placed], where);
    assert.equal(got.get(list[2]), placed);
    assert.equal(got.has(list[0]), false);
});

test('a song nothing places takes the first track, on this album only', () => {
    const list = tracks();
    const plain = song();
    const got = assignRepeatedTracks(list, [plain], where);
    assert.equal(got.get(list[0]), plain);
    assert.equal(got.size, 1);
    assert.equal(assignRepeatedTracks(list, [song({ album: 'Another' })], where).size, 0);
});

test('a new folder never joins one that is there', () => {
    const meta = { artist: 'A', album: 'B', title: 'Intro', newFolder: true };
    assert.equal(songFolderFor(meta, []).path, 'A/B/Intro');
    assert.equal(songFolderFor(meta, ['A/B/Intro']).path, 'A/B/Intro (2)');
    assert.equal(songFolderFor(meta, ['A/B/intro', 'A/B/Intro (2)']).path, 'A/B/Intro (3)');
});

test('adding an album with a repeated title makes two songs with that title, and adding it again no third', async () => {
    const { createTestFolderLibrary: createFolderLibrary } = await import('./storage/nativeReadHarness.mjs');
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: { getItem: () => null }, ...fake, readPack: async () => null });
    await lib.refresh();
    globalThis.majesticFolderLibrary = lib;
    const { addAlbumToFolder } = await import('../src/folderLibraryAdd.js');
    const { folderLibrarySong } = await import('../src/folderLibrarySongs.js');
    const album = { title: 'B', artist: 'A' };
    const list = tracks();
    await addAlbumToFolder(album, list);
    const songs = () => lib.listSongs().map((v) => folderLibrarySong(v.path, lib));
    assert.deepEqual(songs().map((s) => [s.id, s.title]).sort(), [['A/B/Intro (2)', 'Intro'], ['A/B/Intro', 'Intro'], ['A/B/Other', 'Other']]);
    const got = assignRepeatedTracks(list, songs(), where);
    assert.deepEqual([got.get(list[0]).id, got.get(list[2]).id], ['A/B/Intro', 'A/B/Intro (2)']);
    assert.equal(list.filter((t) => t.repeatedTitle && !got.has(t)).length, 0);   // nothing left for a second add
    delete globalThis.majesticFolderLibrary;
});
