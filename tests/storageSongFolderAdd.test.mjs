// Run with: node --test tests/storageSongFolderAdd.test.mjs
// Adding music to the folder library: a song folder with its scores, a .mpak kept as it is, a song with no tab (song.json only), the same song found again.
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from './helpers/memoryStore.js';
import { addToSongFolder, songFolderFor } from '../src/storage/songFolderAdd.js';
import { readSongJson } from '../src/storage/songJson.js';
import { sha256 } from '../src/utils/sha256.js';

const enc = new TextEncoder();
const newStore = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const paths = async (store) => (await store.list('')).map((e) => e.path).sort();

test('songFolderFor: Artist/Album/Song, placeholders, custom music, reserved names, and the spelling of a folder already there', () => {
    assert.equal(songFolderFor({ artist: 'Haken', album: 'Virus', title: 'Carousel' }).path, 'Haken/Virus/Carousel');
    assert.equal(songFolderFor({ artist: '', album: 'Unknown Album', title: 'X' }).path, 'Unknown Artist/Unknown Album/X');
    assert.equal(songFolderFor({ artist: 'A', album: 'Singles / Other', title: 'X' }).path, 'A/Unknown Album/X');
    assert.equal(songFolderFor({ isCustom: true, title: 'Autumn Leaves' }).path, 'Custom Music/Autumn Leaves');
    assert.equal(songFolderFor({ isCustom: true, folderPath: 'Jazz', title: 'Blue' }).path, 'Custom Music/Jazz/Blue');
    assert.equal(songFolderFor({ isCustom: true, folderPath: 'Custom Music', title: 'Blue' }).path, 'Custom Music/Blue');
    assert.equal(songFolderFor({ artist: '_library', album: 'A', title: 'B' }).path, '_library_/A/B', 'a reserved top-level name is never used');
    assert.equal(songFolderFor({ artist: 'A', album: 'B', title: 'sync' }).path, 'A/B/sync_');
    assert.equal(songFolderFor({ artist: 'A', album: 'B', title: 'C/D' }).path.split('/').length, 3, 'a slash in a name never makes a level');
    const known = ['Dream Theater/Falling Into Infinity/Hell’s Kitchen'];
    assert.deepEqual(songFolderFor({ artist: 'dream theater', album: 'FALLING INTO INFINITY', title: 'hell’s kitchen' }, known), { path: known[0], existing: true });
    assert.deepEqual(songFolderFor({ artist: 'DREAM THEATER', album: 'Octavarium', title: 'Octavarium' }, known), { path: 'Dream Theater/Octavarium/Octavarium', existing: false });
});

test('a new song: its folder, the score by its name, song.json with facts, the tab details and the default tab', async () => {
    const store = await newStore();
    const score = enc.encode('gp5 bytes');
    const r = await addToSongFolder(store, { song: { artist: 'Haken', album: 'Virus', title: 'Carousel', year: 2020, trackNumber: 3, recordingMbid: 'r1', artistMbid: 'a1', albumMbid: 'g1' }, scores: [{ name: '03 Carousel.gp', data: score, tuning: 'Drop A', stringCount: 7, sourceUrl: 'about:blank' }] });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.deepEqual(await paths(store), ['Haken/Virus/Carousel/03 Carousel.gp', 'Haken/Virus/Carousel/song.json']);
    const h = await sha256(score);
    const { doc } = await readSongJson(store, 'Haken/Virus/Carousel');
    assert.deepEqual(doc.song, { year: 2020, trackNumber: 3, ids: { musicbrainz: { recording: 'r1', artist: 'a1', releaseGroup: 'g1' } } });
    // where it came from (src/provenance.js): a tab with a source is downloaded, and the address stays in sourceUrl, never in the provenance
    const { provenance, ...details } = doc.tabs[h];
    assert.deepEqual(details, { label: '03 Carousel.gp', tuning: 'Drop A', sourceUrl: 'about:blank', stringCount: 7 });
    assert.equal(provenance.method, 'downloaded');
    assert.match(provenance.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(!JSON.stringify(provenance).includes('about:blank'));
    assert.equal(doc.defaultTab, h);
    assert.equal(r.defaultTab, h);
    assert.equal(doc.title, undefined, 'the path carries the names');
});

test('the same song again: another score goes into its folder, the same bytes are not added twice, a name clash gets a new name, nothing is replaced, the folder wins on facts', async () => {
    const store = await newStore();
    const one = enc.encode('first'), two = enc.encode('second');
    const song = { artist: 'A', album: 'B', title: 'C', year: 1999, recordingMbid: 'r-old' };
    await addToSongFolder(store, { song, scores: [{ name: 'c.gp', data: one }] });
    const known = ['A/B/C'];
    const again = await addToSongFolder(store, { song: { ...song, artist: 'a', year: 2001, recordingMbid: 'r-new', albumMbid: 'g' }, scores: [{ name: 'c.gp', data: one }, { name: 'C.GP', data: two }], known });
    assert.equal(again.ok, true);
    assert.equal(again.created, false);
    assert.deepEqual(again.skipped.map((s) => s.reason), ['already-here']);
    assert.equal(again.added.length, 1);
    assert.match(again.added[0].file, /^C \(2\)\.GP$|^c \(2\)\.gp$|\(2\)/i, again.added[0].file);
    assert.equal(new TextDecoder().decode(await store.read('A/B/C/c.gp')), 'first', 'the first file is not replaced');
    const { doc } = await readSongJson(store, 'A/B/C');
    assert.equal(doc.song.year, 1999, 'a fact the folder has is kept');
    assert.deepEqual(doc.song.ids.musicbrainz, { recording: 'r-old', releaseGroup: 'g' }, 'a missing id is filled, a known one is kept');
    assert.equal(doc.defaultTab, await sha256(two), 'the newest tab opens first');
    assert.equal(Object.keys(doc.tabs).length, 2);
});

test('a .mpak is copied as it is and read in place; the same pack or a pack whose scores are all here is not added again', async () => {
    const store = await newStore();
    const pack = enc.encode('PK fake pack bytes');
    const r = await addToSongFolder(store, { song: { artist: 'Dream Theater', album: 'Octavarium', title: 'Octavarium' }, pack: { name: 'Octavarium.mpak', data: pack, scoreHashes: ['h1'] } });
    assert.equal(r.ok, true);
    assert.deepEqual(r.pack, { file: 'Octavarium.mpak', added: true });
    assert.deepEqual([...(await store.read('Dream Theater/Octavarium/Octavarium/Octavarium.mpak'))], [...pack], 'byte for byte');
    const known = ['Dream Theater/Octavarium/Octavarium'];
    const same = await addToSongFolder(store, { song: { artist: 'Dream Theater', album: 'Octavarium', title: 'Octavarium' }, pack: { name: 'copy.mpak', data: pack }, known });
    assert.deepEqual(same.pack, { file: 'Octavarium.mpak', added: false });
    const held = await addToSongFolder(store, { song: { artist: 'Dream Theater', album: 'Octavarium', title: 'Octavarium' }, pack: { name: 'other.mpak', data: enc.encode('PK other'), scoreHashes: ['h1'] }, known, have: ['h1'] });
    assert.deepEqual(held.pack, { file: null, added: false }, 'its scores are all here');
    assert.equal((await paths(store)).filter((p) => p.endsWith('.mpak')).length, 1);
});

test('a song with no tab (an album added from MusicBrainz) is a folder with only song.json; adding it twice changes nothing', async () => {
    const store = await newStore();
    const song = { artist: 'Animals as Leaders', album: 'Animals as Leaders', title: 'Behaving Badly', trackNumber: 4, year: 2009 };
    const r = await addToSongFolder(store, { song });
    assert.equal(r.ok, true);
    assert.deepEqual(await paths(store), ['Animals as Leaders/Animals as Leaders/Behaving Badly/song.json']);
    const before = (await store.list(''))[0].version;
    const again = await addToSongFolder(store, { song, known: ['Animals as Leaders/Animals as Leaders/Behaving Badly'] });
    assert.equal(again.ok, true);
    assert.equal((await store.list(''))[0].version, before, 'song.json not written again');
});

test('a write that finds a file already there stops without replacing it and says so', async () => {
    const store = await newStore();
    const real = store.write.bind(store);
    store.write = async (p, b, o) => { if (p.endsWith('.gp')) await real(p, enc.encode('someone else'), {}); return real(p, b, o); };
    const r = await addToSongFolder(store, { song: { artist: 'A', album: 'B', title: 'C' }, scores: [{ name: 'c.gp', data: enc.encode('mine') }] });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'conflict');
    assert.equal(new TextDecoder().decode(await store.read('A/B/C/c.gp')), 'someone else');
});
