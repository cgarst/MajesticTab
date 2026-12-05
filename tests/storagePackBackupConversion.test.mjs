// Run with: node --test tests/storagePackBackupConversion.test.mjs
// The pack backup -> folder tree conversion (src/storage/packBackupConversion.js) on a synthetic backup and memoryStore. No real data, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { writeBackup, openBackup, blobSource } from '../src/storage/mtbackup.js';
import { toLibraryDoc, toProfileDoc } from '../src/storage/libraryDocs.js';
import { buildMpak, concatParts, sha256 } from '../src/mpak/core/index.js';
import { bookTitleOf, planPackBackupConversion, readPackScores, runPackBackupConversion, backupSource, describePackConversion } from '../src/storage/packBackupConversion.js';
import { reconcile } from '../src/storage/songFolderReconcile.js';
import { loadSongView } from '../src/storage/songFolderMerge.js';
import { createPackSummaryReader } from '../src/storage/songFolderPackReader.js';
import { readSongJson } from '../src/storage/songJson.js';
import { readPins, readAllRecents, listRecords } from '../src/storage/libraryRecords.js';

const enc = new TextEncoder();
const MB = (n) => `${n}`.padStart(8, '0').replace(/./g, (c) => '0123456789abcdef'[(c.charCodeAt(0) + 3) % 16]).padEnd(8, 'a') + '-0000-4000-8000-000000000000';

async function pack(id, title, artist, score, { pdf = false, audio = 0, youtube = null, sync = false } = {}) {
    const bytes = enc.encode(score);
    const path = pdf ? 'score/Book.pdf' : 'score/a.gp5';
    const manifest = { format: 'mpak', version: 1, id, song: { title, artist }, scores: [{ id: 'main', path, format: pdf ? 'pdf' : 'gp5', sha256: await sha256(bytes), size: bytes.length }] };
    const files = { [path]: bytes };
    if (audio) {
        const a = new Uint8Array(audio).map((_, i) => i % 251);
        manifest.recordings = [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'audio/a.bin', size: audio, sha256: await sha256(a) }] }];
        files['audio/a.bin'] = a;
    }
    if (sync && manifest.recordings) {
        manifest.recordings[0].sync = { main: 'sync/r1.json' };
        files['sync/r1.json'] = enc.encode(JSON.stringify({ version: 1, anchorType: 'bar', points: [{ time: 1, bar: 1 }] }));
    }
    if (youtube) manifest.recordings = [{ id: 'orig', role: 'original', sources: [{ type: 'youtube', videoId: youtube }] }];
    return { blob: new Blob([await concatParts((await buildMpak(manifest, files)).parts)]), sha: await sha256(bytes), bytes };
}

/** A small pack backup: 3 songs with packs (one a container, one the same folder as another), 2 songs with no pack, a setlist, a recent, pins. */
async function fixture({ songAudio = false } = {}) {
    const a = await pack('p1', 'Blackbird', 'The Beatles', 'score one');
    const b = await pack('p2', 'Octavarium', 'Dream Theater', 'score two', { audio: songAudio ? 5000 : 0 });
    const c = await pack('album_c', 'Octavarium', 'Dream Theater', 'pdf bytes of the book', { pdf: true, audio: 5000 });
    const sl = await pack('sl1', 'Equinox', 'Dream Theater', 'pdf bytes of the book', { pdf: true, youtube: 'abcdefghijk' });
    const tab = (id, sha, extra = {}) => ({ id, name: `${id}.gp5`, providerId: 'local', fileType: 'gp', sha256: sha, tuning: 'E Standard', stringCount: 6, ...extra });
    const songs = [
        { id: 'p1', title: 'Blackbird', artist: 'The Beatles', album: 'White Album', year: 1968, trackNumber: 11, artistMbid: MB(1), albumMbid: MB(2), recordingMbid: MB(3), pinned: true, addedAt: 1, defaultTabId: 't1b', tabOptions: [tab('t1a', a.sha), tab('t1b', 'f'.repeat(64)), tab('t1c', a.sha.replace(/^./, '0'))], packId: 'p1' },
        { id: 'p2', title: 'Octavarium', artist: 'Dream Theater', album: 'Octavarium', addedAt: 3, tabOptions: [tab('t2', b.sha)] },
        { id: 'album_c', title: 'Octavarium', artist: 'Dream Theater', album: 'Octavarium', isAlbumTabContainer: true, addedAt: 2, tabOptions: [{ ...tab('t3', c.sha, { fileType: 'pdf' }), name: 'Octavarium Book.pdf' }] },
        { id: 'sl1', title: 'Equinox', artist: 'Dream Theater', album: '', addedAt: 7, defaultTabId: 'tsl', tabOptions: [{ ...tab('tsl', c.sha, { fileType: 'pdf' }), name: 'Equinox (pp. 3-5)', isAlbumRange: true, startPage: 3, endPage: 5 }] },
        { id: 's6', title: 'Quiet', artist: 'Nobody', album: 'Nothing', addedAt: 6, tabOptions: [] },
        { id: 's4', title: 'AC/DC: Live?', artist: 'AC/DC', album: '', year: 1990, addedAt: 4, tabOptions: [] },
        { id: 's5', title: 'Quiet', artist: 'Nobody', album: 'Nothing', addedAt: 5, tabOptions: [] },
    ];
    const library = {
        collections: [{ id: 'default' }], songs,
        recents: [{ id: 'r1', librarySongId: 'p1', tabId: 't1a', openedAt: 900 }, { id: 'r2', librarySongId: 'sl1', tabId: 'tsl', openedAt: 950 }, { id: 'r3', librarySongId: 'album_c', tabId: 't3', openedAt: 960 }],
        setlists: [{ id: 'setlist_1', name: 'Friday', items: [{ id: 'i1', songId: 'p1', tabId: 't1a' }, { id: 'i2', songId: 's5' }, { id: 'i3', songId: 'gone' }] }],
    };
    const settings = { majestictab_pinned_artists: ['Dream Theater'], majestictab_classtab_pins: { composers: [], pieces: [{ composer: 'Sor', title: 'Study 1' }] }, majestictab_tab_sources: [{ id: 'g', name: 'Google' }], instrumentMode: 'x' };
    const blob = await writeBackup({
        libraryDoc: toLibraryDoc(library), profileDoc: toProfileDoc({ settings }),
        packs: [{ packId: 'p1', songId: 'p1', data: a.blob }, { packId: 'p2', songId: 'p2', data: b.blob }, { packId: 'album_c', songId: 'album_c', data: c.blob }, { packId: 'sl1', songId: 'sl1', data: sl.blob }],
        soundFonts: [{ id: 'sf1', name: 'Piano.sf2', addedAt: 5, data: new Uint8Array([1, 2, 3, 4]) }],
        classtab: [{ id: 'archive', name: 'Classical tab archive', data: new Uint8Array([9, 8, 7]) }],
    });
    const opened = await openBackup(blobSource(blob));
    return { blob, opened, packBlobs: { p1: a.blob, p2: b.blob, album_c: c.blob }, hashes: { a: a.sha }, bookBytes: c.bytes };
}
const newStore = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };

test('the plan places each pack at Artist/Album/Song, never changes its input, and reports the folder duplicate', async () => {
    const { opened } = await fixture();
    const header = JSON.parse(JSON.stringify(opened.header));
    const packScores = await readPackScores(opened);
    const plan = planPackBackupConversion(deepFreeze(header), { deviceId: 'dev', now: 5, has: opened.has, packScores });
    const to = Object.fromEntries(plan.files.filter((f) => f.kind === 'pack').map((f) => [f.archive, f.to]));
    assert.equal(to['packs/p1.mpak'], 'The Beatles/White Album/Blackbird/Blackbird.mpak');
    // the container is a book, so it no longer clashes with the song of the same name: no " (2)" for it, and its pack is not copied
    assert.equal(to['packs/p2.mpak'], 'Dream Theater/Octavarium/Octavarium/Octavarium.mpak');
    assert.equal(to['packs/album_c.mpak'], undefined);
    const book = plan.files.find((f) => f.kind === 'book-pdf');
    assert.equal(book.to, 'Dream Theater/Octavarium/Books/Octavarium Book/Octavarium Book.pdf');
    assert.deepEqual([book.archive, book.entry], ['packs/album_c.mpak', 'score/Book.pdf']);
    assert.equal(plan.bookJson[0].path, 'Dream Theater/Octavarium/Books/Octavarium Book/book.json');
    assert.deepEqual(plan.bookJson[0].doc.book, { title: 'Octavarium', artist: 'Dream Theater', album: 'Octavarium' });
    assert.deepEqual(Object.values(plan.bookJson[0].doc.pdfs), [{ label: 'Octavarium Book' }]);
    // the container's pack holds a recording: it is attached to the song with the same title, artist and album (not parked, not dropped)
    assert.equal(plan.parked.length, 0);
    const audio = plan.files.find((f) => f.kind === 'recording-audio');
    assert.deepEqual([audio.to, audio.archive, audio.entry, audio.size], ['Dream Theater/Octavarium/Octavarium/a.bin', 'packs/album_c.mpak', 'audio/a.bin', 5000]);
    assert.equal(audio.sha256.length, 64);
    const octa = plan.songJson.find((j) => j.songId === 'p2').doc;
    assert.deepEqual(octa.recordings.map((r) => [r.id, r.role, r.sources[0].path]), [['r1', 'original', 'a.bin']]);
    assert.equal(plan.counts.attachedRecordings, 2, 'the container recording and the slice\'s own video recording');
    // the slice: a folder under the book, its own song.json with the page range, the artist and album the path cannot say, and its recording; its pack is not copied
    assert.equal(plan.counts.slices, 1);
    const slice = plan.songJson.find((j) => j.songId === 'sl1');
    assert.equal(slice.path, 'Dream Theater/Octavarium/Books/Octavarium Book/Equinox/song.json');
    assert.deepEqual(slice.doc.song, { artist: 'Dream Theater', album: 'Octavarium' });
    assert.deepEqual(Object.values(slice.doc.tabs), [{ label: 'Equinox (pp. 3-5)', startPage: 3, endPage: 5, tuning: 'E Standard', stringCount: 6 }]);
    assert.equal(slice.doc.defaultTab, Object.keys(slice.doc.tabs)[0]);
    assert.deepEqual(slice.doc.recordings, [{ id: 'orig', role: 'original', sources: [{ type: 'youtube', videoId: 'abcdefghijk' }] }]);
    assert.equal(plan.files.some((f) => f.archive === 'packs/sl1.mpak'), false);
    assert.equal(plan.unmapped.some((u) => u.kind === 'pack-not-placed'), false, 'a pack the tree does not copy on purpose (container, slice) is not reported as unplaced');
    // two records for one folder still get " (2)" and a conflict (no pack: Quiet twice)
    assert.deepEqual(plan.conflicts.map((c) => [c.kind, c.path]), [['same-folder', 'Nobody/Nothing/Quiet (2)']]);
    assert.equal(plan.files.find((f) => f.kind === 'soundfont').to, '_library/soundfonts/sf1.sf2', 'a SoundFont goes where the folder library syncs it');
    assert.equal(plan.files.find((f) => f.kind === 'classtab').to, 'classtab/archive');
    assert.equal(plan.counts.songs, 5);
    assert.equal(plan.counts.songsWithoutPack, 3);
    assert.equal(plan.counts.books, 1);
});

test('song.json: no-pack songs always get one, pack songs only when there is something to say; tabs only for scores the pack holds', async () => {
    const { opened, hashes } = await fixture();
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores: await readPackScores(opened) });
    const byPath = Object.fromEntries(plan.songJson.map((j) => [j.path, j.doc]));
    const p1 = byPath['The Beatles/White Album/Blackbird/song.json'];
    assert.equal(p1.pinned, true);
    assert.equal(p1.song.year, 1968);
    assert.equal(p1.song.trackNumber, 11);
    assert.deepEqual(p1.song.ids.musicbrainz, { recording: MB(3), artist: MB(1), releaseGroup: MB(2) });
    assert.deepEqual(Object.keys(p1.tabs), [hashes.a]);            // the other two hashes are not scores of the pack
    assert.equal(p1.tabs[hashes.a].tuning, 'E Standard');
    assert.equal(plan.counts.tabsDropped, 2 + 0);
    // a pack song with a plain name and nothing else has no song.json of its own to write beyond its tab entry
    assert.equal(byPath['Nobody/Nothing/Quiet (2)/song.json'].song.title, 'Quiet', 'the " (2)" folder keeps the real title');
    // no pack: a song.json with the real names where the folder cannot carry them
    const ac = byPath['AC_DC/Unknown Album/AC_DC_ Live_/song.json'];
    assert.equal(ac.song.title, 'AC/DC: Live?');
    assert.equal(ac.song.artist, 'AC/DC');
    assert.equal(ac.song.year, 1990);
    assert.ok(byPath['Nobody/Nothing/Quiet/song.json']);
    // without pack scores, no tab entry is written
    const bare = planPackBackupConversion(opened.header, { deviceId: 'dev' });
    assert.deepEqual(Object.keys(bare.songJson.find((j) => j.songId === 'p1').doc.tabs), []);
    assert.ok(bare.notes.some((n) => /no tab details/.test(n)));
});

test('records come from the existing planner: setlists, this device\'s recents, artist and Classical pins, song pins', async () => {
    const { opened } = await fixture();
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev', now: 7, packScores: await readPackScores(opened) });
    assert.equal(plan.records.setlists.length, 1);
    assert.deepEqual(plan.records.setlists[0].doc.entries.map((e) => e.path), ['The Beatles/White Album/Blackbird', 'Nobody/Nothing/Quiet']);
    // a recent of a range tab resolves to the slice's folder; a recent of the book itself (a container) has no song to point at
    assert.deepEqual(plan.records.recents.doc.entries.map((e) => e.path), ['Dream Theater/Octavarium/Books/Octavarium Book/Equinox', 'The Beatles/White Album/Blackbird']);
    assert.ok(plan.records.unmapped.some((u) => u.kind === 'recent-unknown-song' && u.songId === 'album_c'));
    assert.deepEqual(plan.records.pins.map((p) => p.doc.kind).sort(), ['artist', 'piece']);
    assert.equal(plan.records.songPins.length, 1);
    assert.ok(plan.records.unmapped.some((u) => u.kind === 'setlist-entry-unknown-song'));
    assert.equal(plan.profile, null, 'nothing is written to profile.json (the old layout\'s)');
    const providers = plan.textFiles.find((t) => t.path === '_library/settings/search-providers.json');
    assert.ok(providers, 'the search providers go to their own file in _library/');
    assert.ok(!/instrumentMode/.test(providers.content), 'device-local settings stay out');
    assert.ok(JSON.parse(providers.content).sources.length >= 0);
    assert.equal(JSON.parse(plan.textFiles.find((t) => t.path === '_library/soundfonts/sf1.json').content).id, 'sf1', 'the SoundFont is described beside it');
    assert.ok(describePackConversion(plan).lines.length >= 3);
});

test('run: every file is copied byte for byte, the tree opens, and a second run copies nothing', async () => {
    const { opened, blob, packBlobs, bookBytes } = await fixture();
    const before = new Uint8Array(await blob.arrayBuffer());
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores: await readPackScores(opened) });
    const store = await newStore();
    const run1 = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(run1.ok, true, JSON.stringify(run1.stopped));
    assert.equal(run1.counts.failed, 0);
    const packFile = plan.files.find((f) => f.archive === 'packs/p1.mpak');
    assert.deepEqual(await store.read(packFile.to), new Uint8Array(await packBlobs.p1.arrayBuffer()));
    assert.deepEqual([...await store.read('_library/soundfonts/sf1.sf2')], [1, 2, 3, 4]);
    assert.deepEqual([...await store.read('classtab/archive')], [9, 8, 7]);
    // the archive was only read
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), before);

    // open it with the folder library's own reader
    const rec = await reconcile(store, {});
    assert.equal(rec.roots.length, 7);
    // the container is a book folder: the PDF is the pack's own score entry byte for byte, with a book.json that names it
    const bookRoot = rec.roots.find((r) => r.path === 'Dream Theater/Octavarium/Books/Octavarium Book');
    assert.equal(bookRoot.kind, 'book');
    assert.deepEqual(await store.read('Dream Theater/Octavarium/Books/Octavarium Book/Octavarium Book.pdf'), bookBytes);
    assert.equal(await store.stat('Dream Theater/Octavarium/Books/Octavarium Book/Octavarium Book.mpak'), null, 'the container pack is not copied');
    assert.equal(JSON.parse(new TextDecoder().decode(await store.read('Dream Theater/Octavarium/Books/Octavarium Book/book.json'))).book.title, 'Octavarium');
    const root = rec.roots.find((r) => r.path === 'The Beatles/White Album/Blackbird');
    const { view } = await loadSongView(store, root, { readPack: createPackSummaryReader() });
    assert.equal(view.title, 'Blackbird');
    assert.equal(view.year, 1968);
    assert.equal(view.scores.length, 1);
    assert.equal(view.problems.length, 0, JSON.stringify(view.problems));
    const quiet = rec.roots.find((r) => r.path === 'Nobody/Nothing/Quiet');
    const quietView = (await loadSongView(store, quiet, { readPack: createPackSummaryReader() })).view;
    assert.equal(quietView.title, 'Quiet');
    assert.equal((await readSongJson(store, 'The Beatles/White Album/Blackbird')).doc.pinned, true);
    const pins = await readPins(store);
    assert.deepEqual([pins.artists, pins.pieces], [['Dream Theater'], [{ composer: 'Sor', title: 'Study 1' }]]);
    assert.equal((await readAllRecents(store)).entries.length, 2);
    // the slice finds its PDF in the book by hash and keeps its page range; the song that got the container's recording has it, with the audio file in use
    const sliceRoot = rec.roots.find((r) => r.path === 'Dream Theater/Octavarium/Books/Octavarium Book/Equinox');
    const sv = (await loadSongView(store, sliceRoot, { bookRoot, hashFile: async (p) => sha256(await store.read(p)), hashes: rec.state.hashes })).view;
    assert.deepEqual([sv.scores[0].bookRange.pdfFound, sv.scores[0].bookRange.startPage, sv.scores[0].bookRange.endPage], [true, 3, 5]);
    assert.deepEqual(sv.recordings.map((r) => r.id), ['orig']);
    assert.equal(sv.problems.length, 0, JSON.stringify(sv.problems));
    const octaRoot = rec.roots.find((r) => r.path === 'Dream Theater/Octavarium/Octavarium');
    const ov = (await loadSongView(store, octaRoot, { readPack: createPackSummaryReader() })).view;
    assert.equal(ov.recordings.some((r) => r.sources.some((x) => x.path === 'a.bin')), true);
    assert.deepEqual(ov.unmapped.audio, []);
    assert.equal(quietView.problems.some((p) => p.code === 'nothing-usable'), false, 'a metadata-only song says what it is');
    assert.equal((await listRecords(store, 'setlist')).records.length, 1);

    // second run: nothing is written again
    const writes = [];
    const spy = new Proxy(store, { get: (t, k) => ((k === 'write' || k === 'writeChunks') ? (...a) => { writes.push(a[0]); return t[k](...a); } : t[k]) });
    const run2 = await runPackBackupConversion(spy, plan, backupSource(opened));
    assert.equal(run2.ok, true);
    assert.equal(run2.counts.added, 0);
    assert.equal(run2.counts.unchanged, plan.files.length + plan.bookJson.length + plan.songJson.length + plan.textFiles.length);   // the providers file and the SoundFont description replace profile.json
    assert.deepEqual(writes, [], 'a re-run writes nothing');
    assert.equal(run2.records.written.length, 0);

    // a re-plan later (another process, another moment) is the same plan, so profile.json and the records are found equal too
    await new Promise((r) => setTimeout(r, 5));
    const plan3 = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores: await readPackScores(opened) });
    assert.deepEqual(plan3.profile, plan.profile);
    const run3 = await runPackBackupConversion(store, plan3, backupSource(opened));
    assert.equal(run3.ok, true, JSON.stringify(run3.files.filter((f) => f.change !== 'unchanged')));
    assert.equal(run3.counts.added, 0);
});

test('a failure stops the run, puts the failed file back, and the next run continues', async () => {
    const { opened } = await fixture();
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev' });
    const store = await newStore();
    const sorted = [...plan.files].sort((a, b) => (a.to < b.to ? -1 : 1));
    const victim = sorted[2];
    store.failNext('write', new Error('disk full'), victim.to);
    const run1 = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(run1.ok, false);
    assert.equal(run1.stopped.path, victim.to);
    assert.equal(await store.stat(victim.to), null);
    assert.equal(run1.files.length, 3, 'nothing after the failure was attempted');
    assert.ok(await store.stat(sorted[0].to) && await store.stat(sorted[1].to), 'the verified files before it stay');
    assert.equal(await store.stat('profile.json'), null);
    const run2 = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(run2.ok, true);
    assert.equal(run2.counts.unchanged, 2);
});

test('a copy that does not read back the same is removed and the run stops', async () => {
    const { opened } = await fixture();
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev' });
    const store = await newStore();
    const flip = async function* (chunks) { let first = true; for await (let c of chunks) { if (first) { c = c.slice(); c[10] ^= 1; first = false; } yield c; } };
    const bad = new Proxy(store, { get: (t, k) => (k === 'writeChunks' ? (p, chunks, o) => t.writeChunks(p, p.endsWith('.mpak') ? flip(chunks) : chunks, o) : t[k]) });
    const run = await runPackBackupConversion(bad, plan, backupSource(opened));
    assert.equal(run.ok, false);
    assert.match(run.stopped.reason, /could not be verified/);
    assert.equal(await store.stat(run.stopped.path), null);
});

test('create-only: a different file already at a path is kept, reported, and the run is not ok', async () => {
    const { opened } = await fixture();
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev' });
    const store = await newStore();
    const target = plan.files.find((f) => f.kind === 'soundfont').to;
    await store.write(target, new Uint8Array([42]));
    const run = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(run.counts.kept, 1);
    assert.equal(run.ok, false);
    assert.deepEqual([...await store.read(target)], [42]);
});

test('an entry the archive lacks, and a pack with no song, are listed and not copied', async () => {
    const { opened } = await fixture();
    const header = JSON.parse(JSON.stringify(opened.header));
    header.packs.push({ packId: 'orphan', songId: 'nobody', path: 'packs/orphan.mpak', size: 5 });
    const plan = planPackBackupConversion(header, { deviceId: 'dev', has: (p) => p !== 'soundfonts/Piano.sf2' && opened.has(p) });
    assert.ok(plan.unmapped.some((u) => u.kind === 'pack-without-song'));
    assert.equal(plan.files.some((f) => f.archive === 'packs/orphan.mpak'), false);
});

test('the copy streams: the source is read in pieces and the store gets writeChunks; a store without streaming takes the fallback and ends the same', async () => {
    const { opened } = await fixture();
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev' });
    let pieces = 0;
    const counting = { ...backupSource(opened), chunks: (f) => (async function* () { for await (const c of backupSource(opened).chunks(f)) { pieces++; yield c; } })() };
    const a = await newStore();
    const calls = [];
    const spy = new Proxy(a, { get: (t, k) => (k === 'writeChunks' ? (...x) => { calls.push(x[0]); return t.writeChunks(...x); } : k === 'read' ? () => { throw new Error('no whole read expected'); } : t[k]) });
    // song.json and records are small text files and are read whole; only the copied files are checked here
    const run = await runPackBackupConversion(spy, { ...plan, songJson: [], textFiles: [], profile: null, records: { setlists: [], pins: [], tombstones: [], recents: null, songPins: [] } }, counting);
    assert.equal(run.ok, true, JSON.stringify(run.stopped));
    assert.equal(calls.length, plan.files.length);
    assert.ok(pieces >= plan.files.length);
    const b = createMemoryStore({ capabilities: { stream: false } }); await b.open({ create: true });
    const run2 = await runPackBackupConversion(b, plan, backupSource(opened));
    assert.equal(run2.ok, true);
    for (const f of plan.files) assert.deepEqual(await b.read(f.to), await a.dump().get(f.to));
});

test('a file taken out of a container pack must match the hash the pack records (else it is removed and the run stops); a container without pack scores is listed, not guessed', async () => {
    const { opened } = await fixture();
    const scores = await readPackScores(opened);
    const forged = new Map(scores);
    const real = scores.get('album_c');
    forged.set('album_c', { ...real, scores: real.scores.map((x) => ({ ...x, sha256: x.sha256 })), hashes: real.hashes });
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores: forged });
    const bad = { ...plan, files: plan.files.map((f) => (f.kind === 'book-pdf' ? { ...f, sha256: 'e'.repeat(64) } : f)) };
    const store = await newStore();
    const run = await runPackBackupConversion(store, bad, backupSource(opened));
    assert.equal(run.ok, false);
    assert.match(run.stopped.reason, /do not match the hash/);
    assert.equal(await store.stat(plan.files.find((f) => f.kind === 'book-pdf').to), null);
    const bare = planPackBackupConversion(opened.header, { deviceId: 'dev' });
    assert.ok(bare.unmapped.some((u) => u.kind === 'container-needs-pack-scores'));
    assert.equal(bare.files.some((f) => f.kind === 'book-pdf'), false);
    assert.equal(bare.bookJson.length, 0);
});

test('a container tab that is not a PDF becomes a loose album-level file, and a tab the pack does not hold is listed', async () => {
    const { opened } = await fixture();
    const header = JSON.parse(JSON.stringify(opened.header));
    const c = header.library.songs.find((s) => s.id === 'album_c');
    c.tabOptions.push({ ...c.tabOptions[0], id: 'tx', name: 'Other.gp5', fileType: 'gp', sha256: 'c'.repeat(64) });
    const scores = await readPackScores(opened);
    const plan = planPackBackupConversion(header, { deviceId: 'dev', packScores: scores });
    assert.ok(plan.unmapped.some((u) => u.kind === 'container-tab-not-in-pack' && u.name === 'Other.gp5'));
    // a non-PDF tab that IS in the pack: point its hash at the pack's score entry as a gp5 and the planner puts it at album level
    const real = scores.get('album_c');
    const withGp = new Map(scores);
    withGp.set('album_c', { ...real, scores: [...real.scores, { id: 'x', path: 'score/Other.gp5', format: 'gp5', size: real.scores[0].size, sha256: 'c'.repeat(64) }] });
    const plan2 = planPackBackupConversion(header, { deviceId: 'dev', packScores: withGp });
    assert.equal(plan2.files.find((f) => f.kind === 'album-file').to, 'Dream Theater/Octavarium/Other.gp5');
});


test('a container recording the matching song\'s own pack already holds is not copied again (reported); attachDuplicates copies it anyway', async () => {
    const { opened } = await fixture({ songAudio: true });
    const packScores = await readPackScores(opened);
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores });
    assert.equal(plan.alreadyThere.length, 1);
    assert.deepEqual([plan.alreadyThere[0].from, plan.alreadyThere[0].to, plan.alreadyThere[0].bytes], ['Octavarium', 'Octavarium', 5000]);
    assert.equal(plan.files.some((f) => f.kind === 'recording-audio'), false);
    assert.equal(plan.counts.attachedRecordings, 1, 'only the slice\'s own video recording');
    assert.ok(plan.notes.some((n) => /already in the matching song's own pack/.test(n)));
    const forced = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores, attachDuplicates: true });
    assert.equal(forced.counts.attachedRecordings, 2);
    assert.equal(forced.files.filter((f) => f.kind === 'recording-audio').length, 1);
});

test('a container with recordings and no matching song is parked; with one, its audio, recording and sync file are attached byte for byte and the tree reads them', async () => {
    const c = await pack('album_c', 'Book', 'Band', 'pdf bytes', { pdf: true, audio: 3000, sync: true });
    const lib = (extra) => ({ songs: [{ id: 'album_c', title: 'Book', artist: 'Band', album: 'Rec', isAlbumTabContainer: true, addedAt: 1, tabOptions: [{ id: 't', name: 'Book.pdf', fileType: 'pdf', sha256: c.sha }] }, ...extra], recents: [], setlists: [] });
    const make = async (extra) => openBackup(blobSource(await writeBackup({ libraryDoc: toLibraryDoc(lib(extra)), profileDoc: toProfileDoc({}), packs: [{ packId: 'album_c', songId: 'album_c', data: c.blob }] })));
    const lone = await make([]);
    const parkedPlan = planPackBackupConversion(lone.header, { packScores: await readPackScores(lone) });
    assert.equal(parkedPlan.parked.length, 1);
    assert.equal(parkedPlan.parked[0].syncFiles, 1);
    assert.equal(parkedPlan.files.some((f) => f.kind === 'recording-audio'), false);

    const opened = await make([{ id: 'song1', title: 'Book', artist: 'Band', album: 'Rec', addedAt: 2, tabOptions: [] }]);
    const plan = planPackBackupConversion(opened.header, { packScores: await readPackScores(opened) });
    assert.equal(plan.parked.length, 0);
    const audio = plan.files.find((f) => f.kind === 'recording-audio');
    assert.equal(audio.to, 'Band/Rec/Book/a.bin');
    const store = await newStore();
    const run = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(run.ok, true, JSON.stringify(run.stopped));
    assert.deepEqual(await store.read('Band/Rec/Book/a.bin'), new Uint8Array(3000).map((_, i) => i % 251));
    const doc = JSON.parse(new TextDecoder().decode(await store.read('Band/Rec/Book/song.json')));
    assert.deepEqual(doc.recordings.map((r) => [r.id, r.sources[0].path, r.sync]), [['r1', 'a.bin', undefined]]);
    assert.deepEqual(doc.sync.map((e) => [e.recording, e.file]), [['r1', 'sync/r1.main.json']]);
    assert.equal(JSON.parse(new TextDecoder().decode(await store.read('Band/Rec/Book/sync/r1.main.json'))).anchorType, 'bar');
    const r = await reconcile(store, {});
    const v = (await loadSongView(store, r.roots.find((x) => x.path === 'Band/Rec/Book'), {})).view;
    assert.equal(v.recordings.length, 1);
    // the sync entry names the container's PDF hash; it shows on a song that has that score (here the song has none), so it is kept as an entry and file, not dropped
    assert.deepEqual(v.unmapped.audio, []);
    const again = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(again.counts.added, 0);
});

test('a Custom Music container is titled by its PDF, any other container by its own title', () => {
    assert.equal(bookTitleOf({ title: 'Custom Music', artist: 'Custom Music', album: 'Custom Music' }, { name: 'Jazz Real Book.pdf' }), 'Jazz Real Book');
    assert.equal(bookTitleOf({ title: 'Octavarium', artist: 'Dream Theater' }, { name: 'DT8 - Octavarium.pdf' }), 'Octavarium');
    assert.equal(bookTitleOf({ title: '', artist: 'Custom Music' }, { name: 'X.pdf' }), 'X');
    assert.equal(bookTitleOf({ title: 'Custom Music', artist: 'Custom Music' }, null), 'Custom Music');
});

test('cover links: a Cover Art Archive link becomes the MusicBrainz id the cover is shown from (also when it differs from the album id); only a cover from elsewhere is listed as not carried', async () => {
    const { opened } = await fixture();
    const header = structuredClone(opened.header);
    const songs = header.library.songs;
    const other = '676ab2e6-17e6-32e8-9060-191a931ea7b2';
    for (const s of songs) s.coverUrl = null;
    songs[0].coverUrl = `https://coverartarchive.org/release-group/${other}/front-250`;
    songs[1].coverUrl = 'https://example.invalid/cover.jpg';
    const plan = planPackBackupConversion(header, { deviceId: 'dev', packScores: await readPackScores(opened) });
    const doc = plan.songJson.find((j) => j.songId === songs[0].id).doc;
    assert.equal(doc.song.ids.musicbrainz.releaseGroup, other, 'the picture the person saw');
    assert.ok(plan.notes.includes('coverUrl is not carried for 1 song(s) (no place for it in the tree)'), plan.notes.join(' | '));
});

test('a pack\'s stems become one stem group folder: Stems/ with stems.json, the lead\'s mapping under the group id, picked as the original; other recordings stay in song.json', async () => {
    const score = enc.encode('stem score');
    const bin = (n, k) => new Uint8Array(n).map((_, i) => (i * k) % 251);
    const parts = [['Guitar', 'guitar', bin(300, 3)], ['Bass', 'bass', bin(400, 5)], ['Drums', 'drums', bin(500, 7)]];
    const mix = bin(600, 11);
    const files = { 'score/a.gp5': score, 'audio/mix.mp3': mix, 'sync/stem-1.json': enc.encode(JSON.stringify({ version: 1, recording: 'stem-1', anchorType: 'bar', points: [{ time: 1, bar: 1 }] })) };
    const recordings = [];
    for (const [i, [label, instrument, data]] of parts.entries()) {
        const path = `audio/${label.toLowerCase()}.m4a`;
        files[path] = data;
        recordings.push({ id: `stem-${i + 1}`, role: 'stem', label, sources: [{ type: 'file', path, size: data.length, sha256: await sha256(data) }], stem: { instrument }, ...(i ? { syncFrom: 'stem-1' } : { sync: { main: 'sync/stem-1.json' } }) });
    }
    recordings.push({ id: 'audio-2', role: 'backing', label: 'Mix', sources: [{ type: 'file', path: 'audio/mix.mp3', size: mix.length, sha256: await sha256(mix) }] });
    const manifest = { format: 'mpak', version: 1, id: 'ps', song: { title: 'Tune', artist: 'Band' }, scores: [{ id: 'main', path: 'score/a.gp5', format: 'gp5', sha256: await sha256(score), size: score.length }], recordings };
    const blob = new Blob([await concatParts((await buildMpak(manifest, files)).parts)]);
    const library = { songs: [{ id: 'ps', title: 'Tune', artist: 'Band', album: 'Rec', addedAt: 1, packId: 'ps', tabOptions: [{ id: 't', name: 'Tune.gp5', fileType: 'gp', sha256: await sha256(score) }] }], recents: [], setlists: [] };
    const opened = await openBackup(blobSource(await writeBackup({ libraryDoc: toLibraryDoc(library), profileDoc: toProfileDoc({}), packs: [{ packId: 'ps', songId: 'ps', data: blob }] })));
    const plan = planPackBackupConversion(opened.header, { packScores: await readPackScores(opened), packRule: 'loose' });
    assert.deepEqual(plan.files.filter((f) => f.kind === 'recording-audio').map((f) => f.to).sort(), ['Band/Rec/Tune/Stems/bass.m4a', 'Band/Rec/Tune/Stems/drums.m4a', 'Band/Rec/Tune/Stems/guitar.m4a', 'Band/Rec/Tune/mix.mp3']);
    const store = await newStore();
    const run = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(run.ok, true, JSON.stringify(run.stopped));
    const read = async (p) => JSON.parse(new TextDecoder().decode(await store.read(`Band/Rec/Tune/${p}`)));
    const doc = await read('song.json');
    assert.deepEqual(doc.recordings.map((r) => [r.id, r.role]), [['audio-2', 'backing']]);
    assert.deepEqual(doc.sync.map((e) => [e.recording, e.file]), [['sg-Stems', 'sync/sg-Stems.main.json']]);
    assert.deepEqual(doc.selected, { original: 'sg-Stems', backing: 'sg-Stems' });
    assert.equal((await read('sync/sg-Stems.main.json')).recording, 'sg-Stems');
    const stems = await read('Stems/stems.json');
    assert.deepEqual(stems.stems.map((x) => [x.file, x.name, x.instrument, x.size]), [['guitar.m4a', 'Guitar', 'guitar', 300], ['bass.m4a', 'Bass', 'bass', 400], ['drums.m4a', 'Drums', 'drums', 500]]);
    const r = await reconcile(store, { hashFile: async (path) => sha256(await store.read(path)) });
    const v = (await loadSongView(store, r.roots.find((x) => x.path === 'Band/Rec/Tune'), { readPack: createPackSummaryReader(), hashes: r.state.hashes })).view;
    const group = v.recordings.find((x) => x.id === 'sg-Stems');
    assert.equal(group.stemGroup.stems.length, 3);
    assert.equal(group.syncs.length, 1);
    assert.equal(v.selected.original, 'sg-Stems');
    assert.equal(v.recordings.filter((x) => x.role === 'stem').length, 1);
    assert.deepEqual(v.orphaned.sync, []);
    assert.deepEqual(v.unmapped.audio, []);
    assert.deepEqual(v.problems, []);
});

for (const stemsFirst of [true, false]) test(`a pack with stems ${stemsFirst ? 'before' : 'after'} a full mix: the converted song ${stemsFirst ? 'picks the stem group' : 'keeps the mix'} as the original`, async () => {
    const score = enc.encode('order score');
    const files = { 'score/a.gp5': score };
    const recording = async (id, role, n) => {
        const data = new Uint8Array(n).map((_, i) => (i * n) % 251);
        files[`audio/${id}.m4a`] = data;
        return { id, role, label: id, sources: [{ type: 'file', path: `audio/${id}.m4a`, size: data.length, sha256: await sha256(data) }] };
    };
    const stems = [await recording('guitar', 'stem', 300), await recording('other', 'stem', 400)];
    const mix = await recording('mix', 'original', 600);
    const manifest = { format: 'mpak', version: 1, id: 'po', song: { title: 'Tune', artist: 'Band' }, scores: [{ id: 'main', path: 'score/a.gp5', format: 'gp5', sha256: await sha256(score), size: score.length }], recordings: stemsFirst ? [...stems, mix] : [mix, ...stems] };
    const blob = new Blob([await concatParts((await buildMpak(manifest, files)).parts)]);
    const library = { songs: [{ id: 'po', title: 'Tune', artist: 'Band', album: 'Rec', addedAt: 1, packId: 'po', tabOptions: [{ id: 't', name: 'Tune.gp5', fileType: 'gp', sha256: await sha256(score) }] }], recents: [], setlists: [] };
    const opened = await openBackup(blobSource(await writeBackup({ libraryDoc: toLibraryDoc(library), profileDoc: toProfileDoc({}), packs: [{ packId: 'po', songId: 'po', data: blob }] })));
    const plan = planPackBackupConversion(opened.header, { packScores: await readPackScores(opened), packRule: 'loose' });
    const store = await newStore();
    const run = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(run.ok, true, JSON.stringify(run.stopped));
    const doc = JSON.parse(new TextDecoder().decode(await store.read('Band/Rec/Tune/song.json')));
    assert.equal(doc.selected?.original === 'sg-Stems', stemsFirst, JSON.stringify(doc.selected));
    assert.ok(doc.recordings.some((r) => r.role === 'original'), 'the mix stays in the song');
});

test('a pack with a nested stem layer and stemsComplete converts into a Stems group, inherits mix sync, and picks sg-Stems', async () => {
    const score = enc.encode('layer score');
    const bin = (n, k) => new Uint8Array(n).map((_, i) => (i * k) % 251);
    const mix = bin(600, 11);
    const guitar = bin(300, 3);
    const drums = bin(400, 5);
    const files = {
        'score/a.gp5': score,
        'audio/mix.mp3': mix,
        'audio/guitar.mp3': guitar,
        'audio/drums.mp3': drums,
        'sync/mix.json': enc.encode(JSON.stringify({ version: 1, recording: 'mix', anchorType: 'bar', points: [{ time: 1, bar: 1 }] })),
    };
    const manifest = {
        format: 'mpak', version: 1, id: 'pl', song: { title: 'Tune', artist: 'Band' },
        scores: [{ id: 'main', path: 'score/a.gp5', format: 'gp5', sha256: await sha256(score), size: score.length }],
        recordings: [{
            id: 'mix', role: 'original', label: 'Full mix', stemsComplete: true,
            sync: { main: 'sync/mix.json' },
            sources: [{ type: 'file', path: 'audio/mix.mp3', size: mix.length, sha256: await sha256(mix) }],
            stems: [
                { id: 'guitar', label: 'Guitar', stem: { instrument: 'guitar' }, sources: [{ type: 'file', path: 'audio/guitar.mp3', size: guitar.length, sha256: await sha256(guitar) }] },
                { id: 'drums', label: 'Drums', stem: { instrument: 'drums' }, sources: [{ type: 'file', path: 'audio/drums.mp3', size: drums.length, sha256: await sha256(drums) }] },
            ],
        }],
    };
    const blob = new Blob([await concatParts((await buildMpak(manifest, files)).parts)]);
    const library = { songs: [{ id: 'pl', title: 'Tune', artist: 'Band', album: 'Rec', addedAt: 1, packId: 'pl', tabOptions: [{ id: 't', name: 'Tune.gp5', fileType: 'gp', sha256: await sha256(score) }] }], recents: [], setlists: [] };
    const opened = await openBackup(blobSource(await writeBackup({ libraryDoc: toLibraryDoc(library), profileDoc: toProfileDoc({}), packs: [{ packId: 'pl', songId: 'pl', data: blob }] })));
    const plan = planPackBackupConversion(opened.header, { packScores: await readPackScores(opened), packRule: 'loose' });
    const store = await newStore();
    const run = await runPackBackupConversion(store, plan, backupSource(opened));
    assert.equal(run.ok, true, JSON.stringify(run.stopped));
    const doc = JSON.parse(new TextDecoder().decode(await store.read('Band/Rec/Tune/song.json')));
    assert.equal(doc.selected.original, 'sg-Stems');
    assert.ok(doc.sync.some((e) => e.recording === 'sg-Stems' && e.file === 'sync/sg-Stems.main.json'));
});
