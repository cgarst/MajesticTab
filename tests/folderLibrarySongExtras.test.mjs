// Run with: node --test tests/folderLibrarySongExtras.test.mjs
// Folder library: a tab's tuning, hidden tunings, a custom song's tuning, a linked MIDI file, audio added in bulk, an album's Update metadata,
// the largest-files list and the Classical tab "In your library" mark. Node only; none of the screens are run here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { viewToSong } from '../src/folderLibrarySongs.js';
import { pathScoreTabs } from '../src/folderLibraryPath.js';
import { updateFolderAlbumMetadata } from '../src/folderLibraryMusicBrainz.js';
import { libraryFileRows } from '../src/folderLibraryUsage.js';
import { setHiddenTuning } from '../src/utils/hiddenTunings.js';
import { pieceMatcher } from '../src/classtab/catalog.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };

const u8 = (s) => new TextEncoder().encode(s);
const noPack = async () => { throw new Error('no pack'); };
const REC = '11111111-1111-4111-8111-111111111111', ART = '22222222-2222-4222-8222-222222222222', RG = '33333333-3333-4333-8333-333333333333';

async function library(files = {}) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    for (const [path, text] of Object.entries(files)) await s.write(path, u8(text));
    s.close();
    const lib = createFolderLibrary({ storage: { getItem: () => null }, ...fake, readPack: noPack });
    await lib.refresh();
    return lib;
}
const record = (lib, path) => viewToSong(lib.getSong(path), pathScoreTabs(path, lib));

test('a tab tuning is saved in song.json, and "Not set" stays not set', async () => {
    const lib = await library({ 'Band/Album/Tune/tune.pdf': 'pdf' });
    const [tab] = record(lib, 'Band/Album/Tune').tabOptions;
    assert.equal((await lib.setTabTuning('Band/Album/Tune', { tabId: tab.id, tuning: 'Drop D', stringCount: 6 })).ok, true);
    assert.deepEqual(record(lib, 'Band/Album/Tune').tunings, ['Drop D']);
    await lib.setTabTuning('Band/Album/Tune', { tabId: tab.id, tuning: null });
    assert.deepEqual(record(lib, 'Band/Album/Tune').tunings, []);
});

test('a hidden tuning stays on this device and follows a renamed song', async () => {
    const lib = await library({ 'Band/Album/Tune/tune.pdf': 'pdf' });
    const song = record(lib, 'Band/Album/Tune');
    setHiddenTuning(song.id, song.tabOptions, 'drop-d', true);
    assert.deepEqual(record(lib, 'Band/Album/Tune').hiddenTunings, ['drop-d']);
    assert.equal((await lib.enrichMove('Band/Album/Tune', 'Band/Album/Renamed')).ok, true);
    assert.deepEqual(record(lib, 'Band/Album/Renamed').hiddenTunings, ['drop-d']);
    setHiddenTuning('Band/Album/Renamed', record(lib, 'Band/Album/Renamed').tabOptions, 'drop-d', false);
    assert.deepEqual(record(lib, 'Band/Album/Renamed').hiddenTunings, []);
});

test('a custom song and a custom book keep the tuning given when they were added', async () => {
    const lib = await library();
    const out = await lib.addMusic({ song: { title: 'Drill', isCustom: true, tuning: 'Drop C', stringCount: 7 } });
    assert.deepEqual([record(lib, out.path).tunings, record(lib, out.path).stringCount], [['Drop C'], 7]);
    const book = await lib.addBook({ isCustom: true, name: 'Studies', tuning: 'DADGAD', pdf: { name: 's.pdf', data: u8('pdf') } });
    assert.equal(lib.getSong(book.path).tuning, 'DADGAD');
});

test('a linked MIDI file is kept beside the tab, replaced and removed', async () => {
    const lib = await library({ 'Band/Album/Tune/tune.txt': 'e|---|' });
    const P = 'Band/Album/Tune';
    assert.equal((await lib.setSynthMidi(P, { name: 'b.mid', data: u8('one') })).file, 'b.mid');
    assert.equal(lib.getSong(P).synthMidi, 'b.mid');
    assert.equal(lib.getSong(P).scores.length, 1, 'the MIDI is no tab of its own');
    assert.equal((await lib.setSynthMidi(P, { name: 'z.mid', data: u8('two') })).file, 'z.mid');
    assert.equal(lib.getSong(P).synthMidi, 'z.mid');
    assert.equal(await lib.readFile(`${P}/b.mid`).catch(() => null), null, 'the replaced file is gone');
    await lib.setSynthMidi(P, null);
    assert.equal(lib.getSong(P).synthMidi, undefined);
    assert.equal(lib.getSong(P).scores.length, 1);
});

test('audio added several at a time is chosen for its part after one read of the tree', async () => {
    const lib = await library({ 'Band/Album/Tune/tune.gp5': 'gp' });
    const P = 'Band/Album/Tune';
    for (const [name, role] of [['full.mp3', 'original'], ['no guitar.mp3', 'backing']]) {
        const out = await lib.addAudio(P, { name, data: u8(name), role }, { reread: false });
        assert.equal((await lib.setSelected(P, { role, recordingId: out.recordingId }, { reread: false })).ok, true);
    }
    await lib.refresh();
    const view = lib.getSong(P);
    assert.equal(view.recordings.length, 2);
    assert.ok(view.selected.original && view.selected.backing);
});

test('Update metadata replaces the album songs’ facts and moves a placeholder song into the album', async () => {
    const lib = await library({
        'Band/Real Album/One/a.gp5': 'a', 'Band/Unknown Album/Two/b.gp5': 'b', 'Other/Real Album/One/c.gp5': 'c',
    });
    await lib.setSongFacts('Band/Real Album/One', { trackNumber: 9, year: 1980 });
    const album = {
        title: 'Real Album', artist: 'Band', artistMbid: ART, releaseGroupId: RG, year: 2001,
        tracks: [{ title: 'One', trackNumber: 1, mediumNumber: 1, length: 200, recordingMbid: REC }, { title: 'Two', trackNumber: 2, mediumNumber: 1, length: 210 }],
    };
    const stats = await updateFolderAlbumMetadata(album, { lib });
    assert.deepEqual([stats.matched, stats.updated, stats.moved, stats.problems], [2, 2, 1, []]);
    const one = lib.getSong('Band/Real Album/One');
    assert.deepEqual([one.trackNumber, one.year, one.length], [1, 2001, 200]);
    assert.equal(lib.getSong('Band/Real Album/Two').trackNumber, 2);
    assert.equal(lib.getSong('Other/Real Album/One').year, null);
    assert.equal((await updateFolderAlbumMetadata(album, { lib })).updated, 0);
});

test('the largest files are listed biggest first and Delete removes the file', async () => {
    const lib = await library({ 'Band/Album/Tune/tune.gp5': 'score', 'Band/Album/Tune/extra.mp3': 'x'.repeat(50) });
    const P = 'Band/Album/Tune';
    await lib.addAudio(P, { name: 'take.mp3', data: u8('y'.repeat(200)) });
    const rows = libraryFileRows((await lib.stats()).entries, lib.listSongs());
    assert.deepEqual(rows.map((r) => [r.name, r.owner]), [['take.mp3', 'Band - Tune'], ['extra.mp3', 'Band - Tune'], ['tune.gp5', 'Band - Tune']]);
    for (const row of rows) assert.equal((await lib.housekeep(row.remove.op, row.remove.path, row.remove.req)).ok, true, row.name);
    assert.deepEqual(libraryFileRows((await lib.stats()).entries, lib.listSongs()), []);
});

test('a Classical tab piece added to the library names its song', async () => {
    const lib = await library({ 'Custom Music/Classical tab/Old Add/old.txt': 'tab' });
    await lib.addMusic({ song: { title: 'Study', isCustom: true, folderPath: 'Classical tab' }, scores: [{ name: 'study.txt', data: u8('s'), sourceWebsite: 'Source', sourceUrl: 'study.txt' }] });
    const mine = pieceMatcher(lib.listSongs(), 'Source');
    const [added, byName, none] = ['study.txt', 'old.txt', 'other.txt'].map((tab_url) => mine({ tab_url }));
    assert.deepEqual([added, byName, none], ['Custom Music/Classical tab/Study', 'Custom Music/Classical tab/Old Add', null]);
});
