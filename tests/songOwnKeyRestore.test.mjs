// Run with: node --test tests/songOwnKeyRestore.test.mjs
// A restore or a pack sync adds a song under a passing id, removes it and puts the record back under the song's own id. That song must keep the plain key (its audio choices are
// under it), and its packs must read the plain key when it was given an own key by mistake before this was fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const ls = new Map();
globalThis.localStorage = { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k), key: (i) => [...ls.keys()][i] ?? null, get length() { return ls.size; } };
{ const fake = createFakeIndexedDb(); globalThis.indexedDB = fake.indexedDB; globalThis.IDBKeyRange = fake.IDBKeyRange; }

const lib = await import('../src/libraryStore.js');
const { ownSongKey, assignOwnSongKey } = await import('../src/songKey.js');
const { dataSongKey, keyHasData } = await import('../src/songDataKey.js');

test('a song removed and put back under another id (restore, pack sync) keeps the plain key; a real second song with the same name still gets its own', async () => {
    const passing = await lib.saveSongToLibrary({ id: 'pack-1', title: 'Twin', artist: 'X', album: 'Studio' });
    assert.equal(ownSongKey(passing.id), null);
    // mtbackup.js restore: the record goes back under the id the library knew it by
    await lib.deleteLibraryRecord('song', passing.id);
    await lib.putLibraryRecord('song', { ...passing, id: 'song_final', packId: 'pack-1' });
    assert.equal(ownSongKey('song_final'), null, 'the name it had a moment before is not another song');
    // a live version of the same title, added while the studio one is here, is another song
    await lib.saveSongToLibrary({ id: 'song_live', title: 'Twin', artist: 'X', album: 'Live' });
    assert.ok(ownSongKey('song_live'), 'a real second song gets a key of its own');
    // the same through deleteSongFromLibrary (a merge folds a copy away the same way)
    const copy = await lib.saveSongToLibrary({ id: 'pack-2', title: 'Solo', artist: 'Y', album: 'A' });
    await lib.deleteSongFromLibrary(copy.id, { keepAudio: true });
    await lib.putLibraryRecord('song', { ...copy, id: 'song_solo' });
    assert.equal(ownSongKey('song_solo'), null);
});

test('packs read the plain key for a song given an own key by mistake; never when another song has that artist and title', async () => {
    const song = { id: 'song_m', title: 'Mistake', artist: 'Z' };
    assignOwnSongKey(song);
    const hasData = (k) => keyHasData(k);
    localStorage.setItem(`audio_file_${encodeURIComponent('Z - Mistake')}_original`, 'audio-1');
    assert.equal(await dataSongKey(song, { hasData, others: async () => [song] }), 'Z - Mistake', 'its audio is under the plain key and no other song has the name');
    const other = { id: 'song_other', title: 'Mistake', artist: 'Z', album: 'Live' };
    assert.equal(await dataSongKey(song, { hasData, others: async () => [song, other] }), ownSongKey(song.id), 'the plain key is the other song\'s');
    localStorage.setItem(`audio_file_${encodeURIComponent(ownSongKey(song.id))}_backing`, 'audio-2');
    assert.equal(await dataSongKey(song, { hasData, others: async () => [song] }), ownSongKey(song.id), 'once the own key holds something, it is used');
    assert.equal(await dataSongKey({ id: 'song_p', title: 'Plain', artist: 'Z' }, { hasData, others: async () => { throw new Error('not read'); } }), 'Z - Plain', 'a song with no own key is not looked into');
});
