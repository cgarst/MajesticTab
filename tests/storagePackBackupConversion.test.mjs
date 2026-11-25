// Run with: node --test tests/storagePackBackupConversion.test.mjs
// The pack backup -> folder tree conversion (src/storage/packBackupConversion.js) on a synthetic backup and memoryStore. No real data, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { writeBackup, openBackup, blobSource } from '../src/storage/mtbackup.js';
import { toLibraryDoc, toProfileDoc } from '../src/storage/libraryDocs.js';
import { buildMpak, concatParts, sha256 } from '../src/mpak/core/index.js';
import { planPackBackupConversion, readPackScores, runPackBackupConversion, backupSource, describePackConversion } from '../src/storage/packBackupConversion.js';
import { reconcile } from '../src/storage/songFolderReconcile.js';
import { loadSongView } from '../src/storage/songFolderMerge.js';
import { createPackSummaryReader } from '../src/storage/songFolderPackReader.js';
import { readSongJson } from '../src/storage/songJson.js';
import { readPins, readAllRecents, listRecords } from '../src/storage/libraryRecords.js';

const enc = new TextEncoder();
const MB = (n) => `${n}`.padStart(8, '0').replace(/./g, (c) => '0123456789abcdef'[(c.charCodeAt(0) + 3) % 16]).padEnd(8, 'a') + '-0000-4000-8000-000000000000';

async function pack(id, title, artist, score, { pdf = false, audio = 0 } = {}) {
    const bytes = enc.encode(score);
    const path = pdf ? 'score/Book.pdf' : 'score/a.gp5';
    const manifest = { format: 'mpak', version: 1, id, song: { title, artist }, scores: [{ id: 'main', path, format: pdf ? 'pdf' : 'gp5', sha256: await sha256(bytes), size: bytes.length }] };
    const files = { [path]: bytes };
    if (audio) {
        const a = new Uint8Array(audio).map((_, i) => i % 251);
        manifest.recordings = [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'audio/a.bin', size: audio, sha256: await sha256(a) }] }];
        files['audio/a.bin'] = a;
    }
    return { blob: new Blob([await concatParts((await buildMpak(manifest, files)).parts)]), sha: await sha256(bytes), bytes };
}

/** A small pack backup: 3 songs with packs (one a container, one the same folder as another), 2 songs with no pack, a setlist, a recent, pins. */
async function fixture() {
    const a = await pack('p1', 'Blackbird', 'The Beatles', 'score one');
    const b = await pack('p2', 'Octavarium', 'Dream Theater', 'score two');
    const c = await pack('album_c', 'Octavarium', 'Dream Theater', 'pdf bytes of the book', { pdf: true, audio: 5000 });
    const tab = (id, sha, extra = {}) => ({ id, name: `${id}.gp5`, providerId: 'local', fileType: 'gp', sha256: sha, tuning: 'E Standard', stringCount: 6, ...extra });
    const songs = [
        { id: 'p1', title: 'Blackbird', artist: 'The Beatles', album: 'White Album', year: 1968, trackNumber: 11, artistMbid: MB(1), albumMbid: MB(2), recordingMbid: MB(3), pinned: true, addedAt: 1, defaultTabId: 't1b', tabOptions: [tab('t1a', a.sha), tab('t1b', 'f'.repeat(64)), tab('t1c', a.sha.replace(/^./, '0'))], packId: 'p1' },
        { id: 'p2', title: 'Octavarium', artist: 'Dream Theater', album: 'Octavarium', addedAt: 3, tabOptions: [tab('t2', b.sha)] },
        { id: 'album_c', title: 'Octavarium', artist: 'Dream Theater', album: 'Octavarium', isAlbumTabContainer: true, addedAt: 2, tabOptions: [{ ...tab('t3', c.sha, { fileType: 'pdf' }), name: 'Octavarium Book.pdf' }] },
        { id: 's6', title: 'Quiet', artist: 'Nobody', album: 'Nothing', addedAt: 6, tabOptions: [] },
        { id: 's4', title: 'AC/DC: Live?', artist: 'AC/DC', album: '', year: 1990, addedAt: 4, tabOptions: [] },
        { id: 's5', title: 'Quiet', artist: 'Nobody', album: 'Nothing', addedAt: 5, tabOptions: [] },
    ];
    const library = {
        collections: [{ id: 'default' }], songs,
        recents: [{ id: 'r1', librarySongId: 'p1', tabId: 't1a', openedAt: 900 }],
        setlists: [{ id: 'setlist_1', name: 'Friday', items: [{ id: 'i1', songId: 'p1', tabId: 't1a' }, { id: 'i2', songId: 's5' }, { id: 'i3', songId: 'gone' }] }],
    };
    const settings = { majestictab_pinned_artists: ['Dream Theater'], majestictab_classtab_pins: { composers: [], pieces: [{ composer: 'Sor', title: 'Study 1' }] }, majestictab_tab_sources: [{ id: 'g', name: 'Google' }], instrumentMode: 'x' };
    const blob = await writeBackup({
        libraryDoc: toLibraryDoc(library), profileDoc: toProfileDoc({ settings }),
        packs: [{ packId: 'p1', songId: 'p1', data: a.blob }, { packId: 'p2', songId: 'p2', data: b.blob }, { packId: 'album_c', songId: 'album_c', data: c.blob }],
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
    // the container's pack holds a recording: reported, not dropped silently
    assert.equal(plan.parked.length, 1);
    assert.deepEqual([plan.parked[0].recordings, plan.parked[0].audioFiles, plan.parked[0].audioBytes], [1, 1, 5000]);
    assert.ok(plan.notes.some((n) => /container "Octavarium" also holds 1 recording/.test(n)));
    // two records for one folder still get " (2)" and a conflict (no pack: Quiet twice)
    assert.deepEqual(plan.conflicts.map((c) => [c.kind, c.path]), [['same-folder', 'Nobody/Nothing/Quiet (2)']]);
    assert.equal(to['soundfonts/sf1'] ?? plan.files.find((f) => f.kind === 'soundfont').to, 'soundfonts/sf1');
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
    const plan = planPackBackupConversion(opened.header, { deviceId: 'dev', now: 7 });
    assert.equal(plan.records.setlists.length, 1);
    assert.deepEqual(plan.records.setlists[0].doc.entries.map((e) => e.path), ['The Beatles/White Album/Blackbird', 'Nobody/Nothing/Quiet']);
    assert.equal(plan.records.recents.doc.entries[0].path, 'The Beatles/White Album/Blackbird');
    assert.deepEqual(plan.records.pins.map((p) => p.doc.kind).sort(), ['artist', 'piece']);
    assert.equal(plan.records.songPins.length, 1);
    assert.ok(plan.records.unmapped.some((u) => u.kind === 'setlist-entry-unknown-song'));
    assert.equal(plan.profile.doc.settings.instrumentMode, undefined, 'device-local settings stay out of profile.json');
    assert.ok(plan.profile.doc.settings.majestictab_tab_sources);
    assert.equal(plan.profile.doc.soundFonts[0].id, 'sf1');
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
    assert.deepEqual([...await store.read('soundfonts/sf1')], [1, 2, 3, 4]);
    assert.deepEqual([...await store.read('classtab/archive')], [9, 8, 7]);
    // the archive was only read
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), before);

    // open it with the folder library's own reader
    const rec = await reconcile(store, {});
    assert.equal(rec.roots.length, 6);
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
    assert.equal((await loadSongView(store, quiet, { readPack: createPackSummaryReader() })).view.title, 'Quiet');
    assert.equal((await readSongJson(store, 'The Beatles/White Album/Blackbird')).doc.pinned, true);
    const pins = await readPins(store);
    assert.deepEqual([pins.artists, pins.pieces], [['Dream Theater'], [{ composer: 'Sor', title: 'Study 1' }]]);
    assert.equal((await readAllRecents(store)).entries.length, 1);
    assert.equal((await listRecords(store, 'setlist')).records.length, 1);

    // second run: nothing is written again
    const writes = [];
    const spy = new Proxy(store, { get: (t, k) => ((k === 'write' || k === 'writeChunks') ? (...a) => { writes.push(a[0]); return t[k](...a); } : t[k]) });
    const run2 = await runPackBackupConversion(spy, plan, backupSource(opened));
    assert.equal(run2.ok, true);
    assert.equal(run2.counts.added, 0);
    assert.equal(run2.counts.unchanged, plan.files.length + plan.bookJson.length + plan.songJson.length + 1);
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
    const run = await runPackBackupConversion(spy, { ...plan, songJson: [], profile: null, records: { setlists: [], pins: [], tombstones: [], recents: null, songPins: [] } }, counting);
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
