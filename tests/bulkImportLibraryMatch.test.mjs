// tests/bulkImportLibraryMatch.test.mjs: Bulk import takes a song the library already has before asking MusicBrainz.
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
let asked = 0;
globalThis.fetch = async () => { asked++; return { ok: true, status: 200, json: async () => ({ recordings: [] }) }; };

const { lookup, findReadingInLibrary } = await import('../src/bulkImport/matcher.js');

console.log('Testing Bulk import library matching...');

const song = (id, title, artist, album) => ({ id, title, artist, album });
const songs = [
    song('s1', 'Pull Me Under', 'Dream Theater', 'Greatest Hit'),
    song('s2', 'Home', 'Dream Theater', 'Scenes from a Memory'),
    song('s3', 'Home', 'Foo Fighters', 'Echoes')
];

// On another album than the file's folder names, the library's copy is still the song
const named = findReadingInLibrary({ artist: 'Dream Theater', album: 'Images and Words', title: 'Pull Me Under' }, songs);
assert.deepEqual([named.status, named.pick.songId], ['library', 's1']);
assert.equal(findReadingInLibrary({ artist: '', title: 'Pull Me Under' }, songs), null);

// No artist, one song of that title: that song, as a guess, with no request, whatever artists the folder suggests
const lone = await lookup({ artist: '', title: 'Pull Me Under' }, { songs, knownArtists: new Map([['dream theater', 'Dream Theater']]) });
assert.deepEqual([lone.status, lone.pick.songId, asked], ['maybe', 's1', 0]);

// Two songs of that title: the library cannot say which, so MusicBrainz is asked
const two = await lookup({ artist: '', title: 'Home' }, { songs });
assert.equal(two.status, 'none');
assert.ok(asked > 0);

// A file that names an artist the library does not have is not given another artist's song
const other = await lookup({ artist: 'Metallica', title: 'Pull Me Under' }, { songs });
assert.equal(other.pick, null);

console.log('All Bulk import library matching tests passed.');
