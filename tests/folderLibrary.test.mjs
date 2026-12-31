// Run with: node --test tests/folderLibrary.test.mjs
// src/folderLibrary.js on the fake IndexedDB (tests/storage/fakeIndexedDb.mjs). Not run in a browser.
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import { libraryRule } from '../src/storage/libraryRules.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { isFolderLibraryEnabled, installFolderLibraryHook, createCacheTable, backfillSongJsonIndex } from '../src/folderLibrary.js';
import { createMemoryStore } from './helpers/memoryStore.js';
import { createTestFolderLibrary as createFolderLibrary, inExportApp, cliNativeRead } from './storage/nativeReadHarness.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { saveBookJson, newBookJson } from '../src/storage/bookJson.js';
import { openMpak, bytesSource } from '../src/mpak/pack.js';
import { sha256 } from '../src/utils/sha256.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const noPack = async () => { throw new Error('no pack in this test'); };

// A fake whose every call is recorded, to show the flag-off path touches nothing
function spyFake() {
    const fake = createFakeIndexedDb();
    const calls = [];
    const open = fake.indexedDB.open.bind(fake.indexedDB);
    fake.indexedDB.open = (...a) => { calls.push(['open', a[0]]); return open(...a); };
    return { fake, calls };
}

async function populate(fake) {
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Artist/Album/Song One/song.gp5', u8('gp5 bytes'));
    await s.write('Artist/Album/Song One/take.mp3', u8('audio'));
    const pdf = u8('%PDF book');
    const B = 'Artist/Album/Books/Fake Book';
    await s.write(`${B}/fake.pdf`, pdf);
    const sha = await sha256(pdf);
    await saveBookJson(s, B, { base: null, next: { ...newBookJson(), pdfs: { [sha]: { label: 'Vol 1', pages: 100 } } } });
    await saveSongJson(s, `${B}/Slice`, { base: null, next: { ...newSongJson(), song: { artist: 'Artist', album: 'Album' }, tabs: { [sha]: { book: sha, startPage: 1, endPage: 3 } } } });
    await s.write('Other/Disc/Song A/a.gp5', u8('a'));
    await s.write('Other/Disc/loose.gp5', u8('loose'));
    return s;
}

test('no library here (a browser without its library flag): nothing is opened, read or written, and every call is empty', () => noLibrary(async () => {
    const { fake, calls } = spyFake();
    const lib = createFolderLibrary({ storage: flag(false), ...fake, readPack: noPack });
    assert.equal(lib.enabled, false);
    assert.equal(await lib.refresh(), false);
    assert.deepEqual([...lib.listSongs()], []);
    assert.equal(lib.getSong('x'), null);
    assert.deepEqual([...lib.needsAttention()], []);
    assert.deepEqual(calls, []);
    assert.deepEqual(await fake.indexedDB.databases(), []);
    const target = {};
    assert.equal(installFolderLibraryHook(target, { storage: flag(false) }), null);
    assert.equal('majesticFolderLibrary' in target, false);
}));

test('the folder library is on wherever there is a library', async () => {
    assert.equal(isFolderLibraryEnabled(), true, 'here (node, as the app) a library is kept');
    await noLibrary(async () => {
        assert.equal(isFolderLibraryEnabled(), false, 'a browser without its library flag keeps none');
    });
});

test('flag on: the hook installs, and an empty store gives an empty library', async () => {
    const { fake } = spyFake();
    const target = {};
    const s = createIndexedDbStore(fake);
    const lib = installFolderLibraryHook(target, { storage: flag(true), ...fake, createStore: () => s, nativeRead: cliNativeRead(() => s) });
    assert.equal(target.majesticFolderLibrary, lib);
    assert.deepEqual(await fake.indexedDB.databases(), [], 'installing reads nothing');
    assert.equal(await lib.refresh(), true);
    assert.deepEqual(lib.listSongs(), []);
    assert.deepEqual(lib.needsAttention(), []);
    lib.close();
});

test('flag on: songs, a book with its slice, and a container with Unfiled files', async () => {
    const { fake } = spyFake();
    await populate(fake);
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const paths = lib.listSongs().map((v) => v.path);
    assert.deepEqual(paths, ['Artist/Album/Books/Fake Book', 'Artist/Album/Books/Fake Book/Slice', 'Artist/Album/Song One', 'Other/Disc/Song A']);
    const song = lib.getSong('Artist/Album/Song One');
    assert.deepEqual([song.artist, song.album, song.title, song.kind], ['Artist', 'Album', 'Song One', 'song']);
    assert.equal(song.scores.length, 1);
    assert.equal(lib.getSong('Artist/Album/Books/Fake Book').kind, 'book');
    const slice = lib.getSong('Artist/Album/Books/Fake Book/Slice');
    assert.deepEqual(slice.scores[0].bookRange, { startPage: 1, endPage: 3, pdfFound: true });
    const unfiled = lib.needsAttention().filter((a) => a.kind === 'unfiled');
    assert.deepEqual(unfiled.map((u) => u.path), ['Other/Disc/loose.gp5']);
    assert.equal(lib.getSong('nope'), null);
});

test('a case twin is listed once and the other copy is under needs-attention', async () => {
    const { fake } = spyFake();
    const s = await populate(fake);
    const nativeRead = async (_p, _st, _k, onEvent) => {
        onEvent({ type: 'reconciled', result: {
            roots: [
                { path: 'Artist/Album/Song One', kind: 'song', marked: false, hidden: false, changed: true, fingerprint: 'fp1', parentBook: null, files: [{ path: 'Artist/Album/Song One/song.gp5', rel: 'song.gp5', size: 1, version: 'v1', modifiedTime: '' }], parts: { songJson: false, bookJson: false, scores: ['song.gp5'], pdfs: [], audio: [], mpak: [], sync: [], other: [], tabFolders: [], stemGroups: [] }, flags: [], scoreHashes: { 'song.gp5': 'a'.repeat(64) } },
                { path: 'artist/album/Song One', kind: 'song', marked: false, hidden: true, changed: true, fingerprint: 'fp2', parentBook: null, files: [{ path: 'artist/album/Song One/other.gp5', rel: 'other.gp5', size: 1, version: 'v2', modifiedTime: '' }], parts: { songJson: false, bookJson: false, scores: ['other.gp5'], pdfs: [], audio: [], mpak: [], sync: [], other: [], tabFolders: [], stemGroups: [] }, flags: [], scoreHashes: { 'other.gp5': 'b'.repeat(64) } },
            ],
            issues: [{ code: 'case-twin', paths: ['Artist/Album/Song One', 'artist/album/Song One'], shown: 'Artist/Album/Song One' }],
            unfiled: [], renames: [], state: { table: {}, token: null, songs: {}, hashes: {} },
        } });
        onEvent({ type: 'song', path: 'Artist/Album/Song One', view: { path: 'Artist/Album/Song One', kind: 'song', title: 'Song One', scores: [], recordings: [], problems: [] } });
        return { status: 'done', hashes: {} };
    };
    const lib = createFolderLibrary({ storage: flag(true), ...fake, createStore: () => s, nativeRead });
    await lib.refresh();
    const ones = lib.listSongs().filter((v) => v.path.toLowerCase() === 'artist/album/song one');
    assert.equal(ones.length, 1);
    const att = lib.needsAttention();
    assert.ok(att.some((a) => a.kind === 'issue' && a.code === 'case-twin'));
    assert.ok(att.some((a) => a.kind === 'hidden'));
});

test('the cache table keeps one row per file and persists across two instances', async () => {
    const os = await import('node:os');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-cache-test-'));
    try {
        const { fake } = spyFake();
        await populate(fake);
        const calls = [];
        const s1 = createIndexedDbStore(fake);
        let active = s1;
        const read = cliNativeRead(() => active, { dir, onCall: (c) => calls.push(c) });
        const first = createFolderLibrary({ storage: flag(true), ...fake, createStore: () => s1, nativeRead: read });
        await first.refresh();
        first.close();
        assert.ok(calls[0].events.some((e) => e.type === 'song'));
        // rows are in the cache database, per file
        const db = await new Promise((res, rej) => { const r = fake.indexedDB.open('majestictab_library_cache', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        const rows = await new Promise((res) => { const r = db.transaction(['files'], 'readonly').objectStore('files').getAll(); r.onsuccess = () => res(r.result); });
        assert.ok(rows.some((r) => r.path === 'Artist/Album/Song One/song.gp5' && r.size > 0));
        assert.equal(rows.length, 7);      // every file of the tree, one row each
        // a second instance starts from the saved state and saved views, so nothing is read again
        const s2 = createIndexedDbStore(fake);
        active = s2;
        const second = createFolderLibrary({ storage: flag(true), ...fake, createStore: () => s2, nativeRead: read });
        await second.refresh();
        assert.deepEqual(calls[1].events.filter((e) => e.type === 'song'), []);
        assert.equal(second.listSongs().length, 4);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the cache never touches the existing majestictab_db', async () => {
    const { fake, calls } = spyFake();
    await populate(fake);
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    assert.ok(calls.every(([, name]) => name !== 'majestictab_db'));
    assert.deepEqual([...new Set(calls.map(([, n]) => n))].sort(), ['majestictab_library_cache', 'majestictab_library_files']);
});

test('addMusic: a new song shows in the library at once with its score; the same score again adds nothing; a song with no tab is listed; no library here does nothing', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const score = u8('gp bytes');
    const r = await lib.addMusic({ song: { artist: 'Haken', album: 'Virus', title: 'Carousel', trackNumber: 3 }, scores: [{ name: 'Carousel.gp', data: score }] });
    assert.equal(r.ok, true);
    const view = lib.getSong('Haken/Virus/Carousel');
    assert.ok(view, 'listed without another refresh');
    assert.deepEqual(view.scores.map((s) => s.sha256), [await sha256(score)]);
    assert.equal(view.defaultTab, await sha256(score));
    const again = await lib.addMusic({ song: { artist: 'haken', album: 'virus', title: 'carousel' }, scores: [{ name: 'other name.gp', data: score }] });
    assert.deepEqual([again.path, again.added.length, again.skipped[0]?.reason], ['Haken/Virus/Carousel', 0, 'already-here']);
    const bare = await lib.addMusic({ song: { artist: 'Haken', album: 'Virus', title: 'Invasion', trackNumber: 1 } });
    assert.equal(bare.ok, true);
    assert.ok(lib.getSong('Haken/Virus/Invasion'), 'a song with only song.json is listed');
    await noLibrary(async () => {   // a device that keeps no library
        const off = createFolderLibrary({ storage: flag(false), ...createFakeIndexedDb(), readPack: noPack });
        assert.equal(await off.addMusic({ song: { artist: 'A', album: 'B', title: 'C' } }), null);
    });
});

test('addMusic: what is added last opens first, a pack with its own score too; adding what the song has already leaves the default', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const song = { artist: 'A', album: 'B', title: 'C' };
    const first = u8('first tab'), second = u8('second tab');
    const mine = await sha256(second), theirs = await sha256(u8('pack score'));
    await lib.addMusic({ song, scores: [{ name: 'one.gp', data: first }] });
    assert.equal((await lib.addMusic({ song, scores: [{ name: 'two.gp', data: second }] })).defaultTab, mine);
    assert.equal((await lib.addMusic({ song, scores: [{ name: 'one again.gp', data: first }] })).defaultTab, mine);
    const pack = { name: 'C.mpak', data: u8('pack bytes'), scoreHashes: [theirs] };
    assert.equal((await lib.addMusic({ song, pack })).defaultTab, theirs);
    assert.equal((await lib.addMusic({ song, scores: [{ name: 'three.txt', data: u8('e|-|\n') }], makeDefault: false })).defaultTab, theirs);
    assert.equal((await lib.addMusic({ song, pack })).defaultTab, theirs);
});

test('addAlbumToFolder: one song.json folder per track, read once at the end, a second add of the album adds nothing new', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    let reads = 0;
    const refresh = lib.refresh.bind(lib);
    lib.refresh = () => { reads++; return refresh(); };
    const { addAlbumToFolder } = await import('../src/folderLibraryAdd.js');
    globalThis.majesticFolderLibrary = lib;   // the app's library (getFolderLibrary)
    const album = { title: 'Virus', artist: 'Haken', year: 2020, releaseGroupId: 'g1', artistMbid: 'a1' };
    const tracks = [{ title: 'Prosthetic', trackNumber: 1, recordingMbid: 'r1' }, { title: 'Invasion', trackNumber: 2, recordingMbid: 'r2' }];
    const songs = await addAlbumToFolder(album, tracks);
    assert.deepEqual(songs.map((s) => s.id).sort(), ['Haken/Virus/Invasion', 'Haken/Virus/Prosthetic']);
    assert.equal(reads, 1);
    const again = await addAlbumToFolder(album, tracks);
    assert.equal(again.length, 2);
    assert.equal(lib.listSongs().length, 2);
    delete globalThis.majesticFolderLibrary;
});

test('text tabs: known by their name (file:<name>), so an edit in place keeps the id, its details, the default tab and its mapping; a conflicting edit is not saved; an older reference by hash still finds it', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const r = await lib.addMusic({ song: { artist: 'A', album: 'B', title: 'C' }, scores: [{ name: 'C (text).txt', data: u8('\n'), label: 'C (text)' }] });
    assert.equal(r.ok, true);
    assert.equal(r.added[0].sha256, 'file:C (text).txt');
    let view = lib.getSong('A/B/C');
    assert.deepEqual(view.scores.map((s) => [s.sha256, s.label]), [['file:C (text).txt', 'C (text)']]);
    assert.equal(view.defaultTab, 'file:C (text).txt');
    assert.equal(view.scores[0].hash, await sha256(u8('\n')));
    // a mapping on the text tab
    await lib.addMusic({ song: { artist: 'A', album: 'B', title: 'C' } });
    await lib.noteOpened('A/B/C');
    const rec = await lib.writeMapping('A/B/C', { scoreSha: 'file:C (text).txt', recordingId: 'yt-abc', anchorType: 'bar', points: [{ timeMs: 0, bar: 0 }, { timeMs: 1000, bar: 1 }], newRecording: { id: 'yt-abc', role: 'original', sources: [{ type: 'youtube', videoId: 'abcdefghijk' }] } });
    assert.equal(rec?.ok, true, JSON.stringify(rec));
    // edit the text in place
    const saved = await lib.saveTextTab('A/B/C', 'file:C (text).txt', u8('e|---0---|\n'));
    assert.equal(saved.ok, true);
    view = lib.getSong('A/B/C');
    assert.deepEqual(view.scores.map((s) => s.sha256), ['file:C (text).txt'], 'same id after the edit');
    assert.equal(view.scores[0].hash, await sha256(u8('e|---0---|\n')));
    assert.equal(view.defaultTab, 'file:C (text).txt');
    assert.equal(view.scores[0].label, 'C (text)');
    assert.equal(view.recordings.find((x) => x.id === 'yt-abc')?.syncs[0]?.score, 'file:C (text).txt', 'the mapping still belongs to it');
    assert.deepEqual(view.orphaned, { tabs: [], sync: [] });
    // a second edit based on the version from before the first is refused (another device's change is never overwritten)
    const store = (await lib.storeContext()).store;
    await store.write('A/B/C/C (text).txt', u8('changed elsewhere\n'), {});
    const clash = await lib.saveTextTab('A/B/C', 'file:C (text).txt', u8('mine\n'));
    assert.deepEqual(clash, { ok: false, reason: 'conflict' });
    assert.equal(new TextDecoder().decode(await store.read('A/B/C/C (text).txt')), 'changed elsewhere\n');
});

test('text tabs: song.json details, default tab and mappings recorded by the old hash (from before) are found under the name id', async () => {
    const fake = createFakeIndexedDb();
    const store = createIndexedDbStore(fake);
    await store.open({ create: true });
    const text = u8('e|--3--|\n');
    const h = await sha256(text);
    await store.write('X/Y/Z/z.txt', text, { ifVersion: null });
    await store.write('X/Y/Z/sync/yt-q.json', u8(JSON.stringify({ version: 1, recording: 'yt-q', anchorType: 'bar', scoreSha256: h, points: [{ timeMs: 0, bar: 0 }, { timeMs: 500, bar: 1 }] })), { ifVersion: null });
    await saveSongJson(store, 'X/Y/Z', { base: null, baseVersion: null, next: { ...newSongJson(), tabs: { [h]: { label: 'Old label', tuning: 'E Standard' } }, defaultTab: h, recordings: [{ id: 'yt-q', role: 'original', sources: [{ type: 'youtube', videoId: 'qqqqqqqqqqq' }] }], sync: [{ recording: 'yt-q', score: h, file: 'sync/yt-q.json' }] } });
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const view = lib.getSong('X/Y/Z');
    assert.deepEqual(view.scores.map((s) => [s.sha256, s.label]), [['file:z.txt', 'Old label']]);
    assert.equal(view.defaultTab, 'file:z.txt');
    assert.equal(view.recordings[0].syncs[0]?.score, 'file:z.txt');
    assert.deepEqual(view.orphaned, { tabs: [], sync: [] });
    assert.ok(!view.problems.some((p) => p.code === 'default-tab-unknown'));
});

test('text tabs: an exported pack carries the text with its real sha256 and its mapping', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    await lib.addMusic({ song: { artist: 'A', album: 'B', title: 'T' }, scores: [{ name: 't.txt', data: u8('e|--5--|\n') }] });
    await lib.noteOpened('A/B/T');
    await lib.writeMapping('A/B/T', { scoreSha: 'file:t.txt', recordingId: 'yt-zz', anchorType: 'text', points: [{ timeMs: 0, line: 0 }, { timeMs: 900, line: 1 }], newRecording: { id: 'yt-zz', role: 'original', sources: [{ type: 'youtube', videoId: 'zzzzzzzzzzz' }] } });
    const out = await inExportApp(() => lib.exportMpak('A/B/T'));
    const { manifest, warnings } = await openMpak(bytesSource(new Uint8Array(await out.blob.arrayBuffer())));
    assert.deepEqual(warnings, []);
    assert.equal(manifest.scores[0].sha256, await sha256(u8('e|--5--|\n')));
    assert.ok(!out.warnings.some((w) => w.code === 'score-hash-differs' || w.code === 'score-skipped'), JSON.stringify(out.warnings));
    assert.ok(manifest.recordings[0].sync.main);
});

test('books: a book under the album, the same PDF again adds nothing, slices inside it, an album song with a page range of it, removing the book with its slices', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack, hashFile: undefined });
    await lib.refresh();
    const pdf = u8('%PDF-1.4 fake book');
    const h = await sha256(pdf);
    const b = await lib.addBook({ artist: 'Dream Theater', album: 'Octavarium', name: 'DT8 - Octavarium', pdf: { name: 'DT8 - Octavarium.pdf', data: pdf } });
    assert.deepEqual([b.ok, b.path, b.created, b.pdf.sha256], [true, 'Dream Theater/Octavarium/Books/DT8 - Octavarium', true, h]);
    const view = lib.getSong(b.path);
    assert.equal(view?.kind, 'book');
    const again = await lib.addBook({ artist: 'dream theater', album: 'octavarium', name: 'Other name', pdf: { name: 'x.pdf', data: pdf } });
    assert.deepEqual([again.ok, again.path, again.created], [true, b.path, false], 'the same PDF is the same book');
    // slices
    const sl = await lib.addSlices(b.path, h, [{ title: 'The Root of All Evil', startPage: 3, endPage: 20 }, { title: 'Panic Attack', startPage: 40, endPage: 60, tuning: 'E Standard' }]);
    assert.deepEqual(sl.added, [`${b.path}/The Root of All Evil`, `${b.path}/Panic Attack`]);
    const slice = lib.getSong(`${b.path}/Panic Attack`);
    assert.deepEqual(slice.scores.map((s) => [s.sha256, s.sources[0].kind, s.bookRange.startPage, s.bookRange.endPage]), [[h, 'book', 40, 60]]);
    // an album song with a page range of the book, in its own song.json
    await lib.addMusic({ song: { artist: 'Dream Theater', album: 'Octavarium', title: 'Octavarium', trackNumber: 8 } });
    const set = await lib.setBookPages('Dream Theater/Octavarium/Octavarium', h, { startPage: 61, endPage: 95, label: 'Octavarium (pp. 61-95)' });
    assert.equal(set.ok, true);
    const song = lib.getSong('Dream Theater/Octavarium/Octavarium');
    assert.deepEqual(song.scores.map((s) => [s.sha256, s.sources[0].kind, s.sources[0].book, s.sources[0].pdf, s.bookRange.startPage, s.label]), [[h, 'book', b.path, 'DT8 - Octavarium.pdf', 61, 'Octavarium (pp. 61-95)']]);
    assert.equal(song.defaultTab, h);
    assert.deepEqual(song.problems.filter((p) => p.code === 'book-pdf-missing'), []);
    // removing the book: the plan lists its slices; the album song outside it is not touched
    const plan = await lib.planDelete(b.path, { book: true });
    assert.equal(plan.ok, true, JSON.stringify(plan.problems));
    assert.deepEqual(plan.slices, [`${b.path}/Panic Attack`, `${b.path}/The Root of All Evil`]);
    assert.equal(plan.files.at(-1).path, `${b.path}/book.json`, 'book.json goes last');
    assert.equal((await lib.planDelete(b.path)).ok, false, 'the song delete does not take a book');
    const done = await lib.applyDelete(plan, { confirmed: true });
    assert.equal(done.ok, true);
    assert.equal(lib.getSong(b.path), null);
    assert.equal(lib.getSong(`${b.path}/Panic Attack`), null);
    assert.ok(lib.getSong('Dream Theater/Octavarium/Octavarium'), 'the album song stays');
});

test('a Classical piece: its MIDI beside the text tab is the tab\'s synth (not a tab), its video is the Original, and opening the tab hands the MIDI to the player', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const midi = u8('MThd fake midi');
    const r = await lib.addMusic({
        song: { title: 'Romance', isCustom: true, folderPath: 'Classical tab' },
        scores: [{ name: 'romance.txt', data: u8('e|--0--|\n'), label: 'Romance' }],
        recordings: [{ id: 'yt-abcdefghijk', role: 'original', sources: [{ type: 'youtube', videoId: 'abcdefghijk' }] }],
        select: { original: 'yt-abcdefghijk' },
        extras: [{ name: 'romance.mid', data: midi }],
    });
    assert.equal(r.ok, true);
    const view = lib.getSong('Custom Music/Classical tab/Romance');
    assert.deepEqual(view.scores.map((s) => s.format), ['txt'], 'the MIDI is not a tab');
    assert.equal(view.synthMidi, 'romance.mid');
    assert.equal(view.selected.original, 'yt-abcdefghijk');
    assert.ok(view.recordings.some((x) => x.id === 'yt-abcdefghijk'));
    const { fileForPath } = await import('../src/folderLibraryPath.js');
    const file = await fileForPath('Custom Music/Classical tab/Romance', null, lib);
    assert.deepEqual([...file.synthMidiBytes], [...midi]);
    assert.equal(file.synthMidiName, 'romance.mid');
    // a MIDI file alone in a song folder is still a tab
    await lib.addMusic({ song: { artist: 'A', album: 'B', title: 'Only midi' }, scores: [{ name: 'x.mid', data: midi }] });
    assert.deepEqual(lib.getSong('A/B/Only midi').scores.map((s) => s.format), ['midi']);
    // adding the piece again writes nothing new
    const again = await lib.addMusic({ song: { title: 'Romance', isCustom: true, folderPath: 'Classical tab' }, scores: [{ name: 'romance.txt', data: u8('e|--0--|\n') }], extras: [{ name: 'romance.mid', data: midi }] });
    assert.equal(again.added.length, 0);
    assert.equal((await (await lib.storeContext()).store.list('Custom Music/Classical tab/Romance/')).length, 3, 'tab, MIDI and song.json');
});

test('setSongNames with a year: an album\'s year goes to each song in one batch, a song\'s track number stays', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    await lib.addMusic({ song: { artist: 'A', album: 'B', title: 'One', trackNumber: 1, year: 1990 } });
    await lib.addMusic({ song: { artist: 'A', album: 'B', title: 'Two', trackNumber: 2 } });
    const r = await lib.setSongNames([{ path: 'A/B/One', year: 1994 }, { path: 'A/B/Two', year: 1994 }]);
    assert.equal(r.ok, true);
    assert.deepEqual(['A/B/One', 'A/B/Two'].map((p) => [lib.getSong(p).year, lib.getSong(p).trackNumber]), [[1994, 1], [1994, 2]]);
});

test('books move: a book with its slices into another album\'s Books folder; an album moves with its books; without books: true a book still stops the plan', async () => {
    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const pdf = u8('%PDF-1.4 book to move');
    const h = await sha256(pdf);
    const b = await lib.addBook({ artist: 'A', album: 'Old', name: 'Tab Book', pdf: { name: 'Tab Book.pdf', data: pdf } });
    await lib.addSlices(b.path, h, [{ title: 'Song One', startPage: 1, endPage: 2 }]);
    await lib.addMusic({ song: { artist: 'A', album: 'New', title: 'Elsewhere' } });
    assert.equal((await lib.planMove(b.path, 'A/New/Books/Tab Book')).ok, false, 'a book needs books: true');
    const plan = await lib.planMove(b.path, 'A/New/Books/Tab Book', { books: true });
    assert.equal(plan.ok, true, JSON.stringify(plan.problems));
    const out = await lib.applyMove(plan, { confirmed: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(lib.getSong('A/New/Books/Tab Book')?.kind, 'book');
    assert.deepEqual(lib.getSong('A/New/Books/Tab Book/Song One').scores.map((s) => [s.sha256, s.sources[0].pdf]), [[h, 'Tab Book.pdf']], 'the slice still finds its PDF');
    assert.equal(lib.getSong(b.path), null);
    // an album that holds a book moves with it (Edit album)
    await lib.addMusic({ song: { artist: 'A', album: 'New', title: 'Elsewhere' } });
    await lib.setBookPages('A/New/Elsewhere', h, { startPage: 2, endPage: 2 });
    const album = await lib.planMove('A/New', 'A/Renamed', { books: true });
    assert.equal(album.ok, true, JSON.stringify(album.problems));
    assert.equal((await lib.applyMove(album, { confirmed: true })).ok, true);
    assert.deepEqual(lib.getSong('A/Renamed/Elsewhere').scores.map((s) => [s.sources[0].book, s.bookRange.startPage]), [['A/Renamed/Books/Tab Book', 2]], 'the album song still finds the moved book');
});

test('the first read says how far it is and lists the songs read so far; a later read says nothing and keeps its list', async () => {
    const { fake } = spyFake();
    await populate(fake);
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    const seen = [];
    const had = globalThis.dispatchEvent;
    globalThis.dispatchEvent = (e) => { if (e.type === 'folderLibrary:reading') seen.push({ ...e.detail, listed: lib.listSongs().length, progress: lib.readingProgress() }); return true; };
    try {
        assert.equal(lib.readingProgress(), null, 'nothing is being read yet');
        await lib.refresh();
        assert.equal(seen[0].phase, 'start');
        assert.equal(seen.at(-1).phase, 'done');
        const total = seen.find((s) => s.phase === 'progress' && s.scanPhase === 'songs').total;
        assert.equal(total, 4, 'the songs and books to read are counted before they are read');
        assert.ok(seen.some((s) => s.listed < total), 'a read in progress lists fewer than the whole library');
        assert.equal(lib.listSongs().length, 4);
        assert.equal(lib.readingProgress(), null, 'the read is over');
        const before = seen.length;
        await lib.refresh();
        assert.equal(seen.length, before, 'a later read is not a first read: no events');
    } finally { globalThis.dispatchEvent = had; lib.close(); }
});

test('Android: a first read that is over within a couple of seconds posts no background notification', async () => {
    const { fake } = spyFake();
    await populate(fake);
    const calls = [];
    const had = globalThis.window;
    globalThis.window = { __TAURI__: {}, AndroidBackgroundTasks: { begin: (...a) => calls.push(['begin', ...a]), update: () => {}, end: (...a) => calls.push(['end', ...a]) } };
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    try { await lib.refresh(); } finally { globalThis.window = had; lib.close(); }
    assert.deepEqual(calls, []);
});

test('readingProgress is set as soon as refresh starts, even while createStore is pending, and cleared if createStore fails', async () => {
    const { fake } = spyFake();
    let rejectStore;
    const lib = createFolderLibrary({
        storage: flag(true),
        ...fake,
        createStore: () => new Promise((_, rej) => { rejectStore = rej; }),
        readPack: noPack,
    });
    const pending = lib.refresh();
    assert.deepEqual(lib.readingProgress(), { scanPhase: 'listing', listed: 0, current: 0, total: 0 });
    rejectStore(new Error('folder unavailable'));
    await assert.rejects(pending, /folder unavailable/);
    assert.equal(lib.readingProgress(), null);
    lib.close();
});

test('clearIndex wipes the saved folder index so the next refresh re-reads fresh from disk', async () => {
    const { fake } = spyFake();
    await populate(fake);
    const cache = createCacheTable({ ...fake });
    await cache.putKv('keepMe', { ok: true });
    cache.close();

    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    const seen = [];
    const had = globalThis.dispatchEvent;
    globalThis.dispatchEvent = (e) => { if (e.type === 'folderLibrary:reading') seen.push(e.detail.phase); return true; };
    try {
        await lib.refresh();
        assert.equal(await lib.hasSavedIndex(), true);
        assert.ok(lib.snapshot());
        assert.equal(lib.listSongs().length, 4);

        const cleared = await lib.clearIndex();
        assert.ok(cleared >= 1);
        assert.equal(await lib.hasSavedIndex(), false);
        assert.equal(lib.snapshot(), null);
        assert.equal(lib.listSongs().length, 0);

        // Other kv metadata in the cache table is preserved
        const afterClear = createCacheTable({ ...fake });
        assert.deepEqual(await afterClear.getKv('keepMe'), { ok: true });
        afterClear.close();

        // Next refresh runs as a fresh firstRead
        seen.length = 0;
        await lib.refresh();
        assert.equal(seen[0], 'start');
        assert.equal(seen.at(-1), 'done');
        assert.equal(await lib.hasSavedIndex(), true);
        assert.equal(lib.listSongs().length, 4);
    } finally {
        globalThis.dispatchEvent = had;
        lib.close();
    }
});

test('backfillSongJsonIndex writes score and pack index entries and skips up-to-date folders', async () => {
    const store = createMemoryStore();
    await store.open({ create: true });
    await store.write('Band/Album/Song/Tab.gp5', u8('score-bytes'));
    await store.write('Band/Album/Song/Song.mpak', u8('pack-bytes'));
    const sha = 'a'.repeat(64);
    const roots = [{
        path: 'Band/Album/Song',
        kind: 'song',
        hidden: false,
        files: [{ rel: 'Tab.gp5', size: 11 }, { rel: 'Song.mpak', size: 10 }],
        scoreHashes: { 'Tab.gp5': sha },
    }];
    const rows = new Map([['Band/Album/Song', { upkeep: { scores: [{ file: 'Tab.gp5', size: 11, sha256: sha }], packs: [{ file: 'Song.mpak', size: 10, summary: { id: 'p1', scores: [], recordings: [], warnings: [] } }] } }]]);
    assert.equal(await backfillSongJsonIndex(store, roots, rows), 1);
    const sj = JSON.parse(new TextDecoder().decode(await store.read('Band/Album/Song/song.json')));
    assert.deepEqual(sj.index.scores['Tab.gp5'], { size: 11, sha256: sha });
    assert.deepEqual(sj.index.packSummaries['Song.mpak'], { size: 10, summary: { id: 'p1', scores: [], recordings: [], warnings: [] } });
    assert.equal(await backfillSongJsonIndex(store, roots, rows), 0, 'what is written already is not written again');
});

test('backfillSongJsonIndex removes the earlier index.packs and its sync points', async () => {
    const store = createMemoryStore();
    await store.open({ create: true });
    const summary = { id: 'p1', scores: [], recordings: [{ id: 'r1', sync: { s1: { version: 1, anchorType: 'bar', points: [{ timeMs: 0, bar: 0 }] } } }], warnings: [] };
    const doc = { format: 'majestictab_song', version: 1, index: { packs: { 'Song.mpak': { size: 10, summary } } } };
    await store.write('Band/Album/Song/song.json', u8(JSON.stringify(doc, null, 2)));
    const roots = [{ path: 'Band/Album/Song', kind: 'song', hidden: false, files: [{ rel: 'Song.mpak', size: 10 }], scoreHashes: {} }];
    // the read's upkeep carries the summaries with stubs for their points (library-read's run.rs)
    const slim = await libraryRule('slimSummary', { summary });
    const rows = new Map([['Band/Album/Song', { upkeep: { packs: [{ file: 'Song.mpak', size: 10, summary: slim }], legacy: true } }]]);
    assert.equal(await backfillSongJsonIndex(store, roots, rows), 1);
    const text = new TextDecoder().decode(await store.read('Band/Album/Song/song.json'));
    assert.ok(!text.includes('"points"') && !text.includes('"packs"'));
    assert.equal(JSON.parse(text).index.packSummaries['Song.mpak'].summary.recordings[0].sync.s1.count, 1);
});

test('exportMpak and exportAll: null where there is no library; a song exports and an unknown path is null', async () => {
    const off = await noLibrary(() => ({ lib: createFolderLibrary({ storage: flag(), ...createFakeIndexedDb() }) }));
    assert.equal(await noLibrary(() => off.lib.exportMpak('a/b/c')), null);
    assert.equal(await noLibrary(() => off.lib.exportAll({ sink: async () => {} })), null);

    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(), ...fake });
    await lib.refresh();
    const store = createIndexedDbStore(fake);
    await store.open({ create: true });
    await store.write('Band/Album/Tune/Tune.gp5', u8('score'));
    await store.write('Band/Album/Tune/take.flac', u8('audio'));
    await lib.refresh();
    await inExportApp(async () => {
        const out = await lib.exportMpak('Band/Album/Tune');
        assert.equal(out.filename, 'Band - Tune.mpak');
        assert.deepEqual((await openMpak(bytesSource(new Uint8Array(await out.blob.arrayBuffer())))).warnings, []);
        assert.equal(await lib.exportMpak('no/such/song'), null);
        const names = [];
        const all = await lib.exportAll({ sink: async ({ name }) => names.push(name) });
        assert.deepEqual([names, all.exported], [['Band/Album/Tune.mpak'], 1]);
    });
});
