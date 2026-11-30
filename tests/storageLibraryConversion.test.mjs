// Run with: node --test tests/storageLibraryConversion.test.mjs
// The in-app conversion core (src/storage/libraryConversion.js) on a synthetic snapshot and memoryStore: dry run, run, cancel, resume, failure, undo. No real data, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { writeBackup, openBackup, blobSource } from '../src/storage/mtbackup.js';
import { toLibraryDoc, toProfileDoc } from '../src/storage/libraryDocs.js';
import { buildMpak, concatParts, sha256 } from '../src/mpak/core/index.js';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { readFileSync } from 'node:fs';
import { verifyBackupArchive } from '../src/storage/mtbackup.js';
import { planConversion, describeConversion, conversionReportText, runConversion, undoConversion, undoPlan, conversionStatus, plannedPaths, snapshotKey, MANIFEST_KEY, userFileCount } from '../src/storage/libraryConversion.js';
import { reconcile } from '../src/storage/songFolderReconcile.js';
import { loadSongView } from '../src/storage/songFolderMerge.js';
import { createPackSummaryReader } from '../src/storage/songFolderPackReader.js';
import { readSongJson } from '../src/storage/songJson.js';
import { readPins, readAllRecents, listRecords, pin as pinRecord } from '../src/storage/libraryRecords.js';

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
const SNAP = { verified: true, key: 'k', name: 'snap.mtbackup', saved: 'file' };
const newKv = () => { const m = new Map(); return { get: async (k) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null), put: async (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { m.delete(k); }, _m: m }; };
const listing = async (store) => (await store.list('')).map((e) => `${e.path}:${e.size}`).sort();
const setup = async () => {
    const fx = await fixture();
    const { plan } = await planConversion(fx.opened, { deviceId: 'dev' });
    return { ...fx, plan, store: await newStore(), kv: newKv() };
};
const snapshotBytes = async (blob) => sha256(new Uint8Array(await blob.arrayBuffer()));

test('verifyBackupArchive accepts the backup it was made from and names what is wrong with a damaged or mismatched one', async () => {
    const { blob, opened } = await fixture();
    const good = await verifyBackupArchive(blobSource(blob), { songs: 7, packs: 4, soundFonts: 1, size: blob.size });
    assert.deepEqual(good.problems, []);
    assert.equal(good.ok, true);
    assert.equal(good.entries, 1 + 4 + 1 + 1);
    assert.equal(good.bytes, opened.header.summary.bytes);
    const wrong = await verifyBackupArchive(blobSource(blob), { songs: 8, packs: 5, size: blob.size + 1 });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.problems.length, 3);
    const cut = await verifyBackupArchive(blobSource(blob.slice(0, blob.size - 40)), {});
    assert.equal(cut.ok, false);
    assert.match(cut.problems[0], /does not open as a backup/);
    const junk = await verifyBackupArchive(blobSource(new Blob([new Uint8Array(500)])), {});
    assert.equal(junk.ok, false);
});

test('the dry run counts, names the parked items in words and says the old library and the cloud copy are not changed', async () => {
    const { plan, store } = await setup();
    const d = describeConversion(plan, { existing: 0 });
    assert.equal(d.blockers.length, 0);
    assert.ok(d.summary[0].startsWith('6 songs will get a folder: 2 with their pack, 1 slice of a book and 3 with only a description.'), d.summary[0]);
    assert.ok(d.summary.some((l) => /4 packs|3 packs/.test(l) || /pack/.test(l)));
    assert.ok(d.parked.some((l) => /share the folder name/.test(l)));
    assert.ok(d.notices.includes('Nothing is read from the cloud or sent to it while the conversion runs. Your cloud copy of the library is not changed.'));
    assert.ok(d.notices.includes('The library on this device is not changed or removed.'));
    assert.ok(!d.notices.some((l) => /undo/i.test(l)), 'undo is not offered');
    // a store that already holds files blocks a fresh start, but not a resume
    assert.equal(describeConversion(plan, { existing: 3 }).blockers.length, 1);
    assert.equal(describeConversion(plan, { existing: 3, resuming: true }).blockers.length, 0);
    assert.equal((await store.list('')).length, 0, 'describing writes nothing');
});

test('a full run converts, seals and records what it created; undo returns the store to empty and removes the manifest; the snapshot is untouched', async () => {
    const { plan, store, kv, opened, blob } = await setup();
    const before = await snapshotBytes(blob);
    const res = await runConversion({ snapshot: SNAP, store, kv, opened, plan, deviceId: 'dev', snapshot: { ...SNAP, name: 's.mtbackup', size: blob.size } });
    assert.equal(res.ok, true, JSON.stringify(res.run?.stopped));
    assert.equal(res.state, 'done');
    const m = await conversionStatus(kv);
    assert.equal(m.state, 'done');
    assert.deepEqual(m.planned, plannedPaths(plan));
    assert.equal(Object.keys(m.sealed).length, (await store.list('')).length, 'every file in the store is one the conversion made and sealed');
    assert.equal(m.source, snapshotKey(opened.header));
    assert.equal(m.snapshot.key, 'k');
    // a second run is refused while the first stands
    assert.equal((await runConversion({ snapshot: SNAP, store, kv, opened, plan })).reason, 'already-converted');
    // undo: dry plan first, then the real thing
    const up = await undoPlan({ store, kv });
    assert.equal(up.remove.length, (await store.list('')).length);
    assert.deepEqual([up.changed.length, up.addedSince.length], [0, 0]);
    const u = await undoConversion({ store, kv });
    assert.equal(u.ok, true);
    assert.equal(u.removed, up.remove.length);
    assert.equal((await store.list('')).length, 0, 'the store is empty again');
    assert.equal(await conversionStatus(kv), null);
    assert.equal(await snapshotBytes(blob), before, 'the snapshot bytes are unchanged');
    // after an undo a new conversion can start
    assert.equal((await runConversion({ snapshot: SNAP, store, kv, opened, plan })).ok, true);
});

test('the Classical pins the app copies once when the flag comes on do not block the conversion, are not overwritten, and undo keeps them; any other file still blocks it', async () => {
    const { plan, store, kv, opened } = await setup();
    await pinRecord(store, { kind: 'piece', composer: 'Sor', name: 'Study 1' });   // what copyOldClasstabPinsOnce writes
    const pinFiles = await store.list('');
    assert.equal(pinFiles.length, 1);
    assert.equal(userFileCount(pinFiles), 0);
    assert.equal(describeConversion(plan, { existing: userFileCount(pinFiles) }).blockers.length, 0);
    const res = await runConversion({ snapshot: SNAP, store, kv, opened, plan, deviceId: 'dev' });
    assert.equal(res.ok, true, JSON.stringify(res.run?.stopped));
    assert.deepEqual((await conversionStatus(kv)).preexisting, [pinFiles[0].path]);
    assert.equal((await store.list('')).find((e) => e.path === pinFiles[0].path).version, pinFiles[0].version, 'the pin file is left as it was');
    assert.equal((await undoConversion({ store, kv })).ok, true);
    assert.deepEqual((await store.list('')).map((e) => e.path), [pinFiles[0].path], 'undo keeps the pin');
    // a file the person made still blocks a fresh run
    await store.write('Someone/Song/a.gp', new Uint8Array([1]));
    const refused = await runConversion({ snapshot: SNAP, store, kv, opened, plan, deviceId: 'dev' });
    assert.deepEqual([refused.reason, refused.existing], ['not-empty', 1]);
});

test('a cancelled run stops with its verified files in place, resumes to the same tree a straight run makes, and undoes to empty', async () => {
    const { plan, store, kv, opened } = await setup();
    const straight = await newStore();
    await runConversion({ snapshot: SNAP, store: straight, kv: newKv(), opened, plan });
    let seen = 0;
    const r1 = await runConversion({ snapshot: SNAP, store, kv, opened, plan, shouldStop: () => ++seen > 3 });
    assert.equal(r1.ok, false);
    assert.equal(r1.state, 'stopped');
    const partial = (await store.list('')).length;
    assert.ok(partial > 0 && partial < (await straight.list('')).length);
    assert.equal((await conversionStatus(kv)).state, 'stopped');
    // a new start without resume is refused, with the manifest left alone
    assert.equal((await runConversion({ snapshot: SNAP, store, kv, opened, plan })).reason, 'unfinished');
    const r2 = await runConversion({ snapshot: SNAP, store, kv, opened, plan, resume: true });
    assert.equal(r2.ok, true);
    assert.ok(r2.run.counts.unchanged >= 3, 'files already there and equal are skipped, not written again');
    assert.deepEqual(await listing(store), await listing(straight));
    // partial run, undone
    const s2 = await newStore(), kv2 = newKv();
    seen = 0;
    await runConversion({ snapshot: SNAP, store: s2, kv: kv2, opened, plan, shouldStop: () => ++seen > 5 });
    assert.ok((await s2.list('')).length > 0);
    const u = await undoConversion({ store: s2, kv: kv2 });
    assert.equal(u.ok, true);
    assert.equal((await s2.list('')).length, 0);
    assert.equal(await conversionStatus(kv2), null);
});

test('the first failure stops the run, the failed file is put back, earlier files stay, and resume or undo both work', async () => {
    const { plan, store, kv, opened } = await setup();
    const victim = plan.files.filter((f) => f.kind === 'pack').map((f) => f.to).sort()[1];
    const flaky = { ...opened, chunks: (e) => opened.chunks(e) };
    const source = opened.chunks;
    let broken = true;
    flaky.chunks = (e) => (broken && e.path === plan.files.find((f) => f.to === victim).archive ? (async function* () { yield new Uint8Array(10); throw new Error('the source failed'); })() : source(e));
    const res = await runConversion({ snapshot: SNAP, store, kv, opened: flaky, plan });
    assert.equal(res.ok, false);
    assert.equal(res.state, 'failed');
    assert.equal(res.run.stopped.path, victim);
    assert.equal(await store.stat(victim), null, 'the failed file is not left behind');
    assert.ok((await store.list('')).length > 0, 'the files before it stay');
    assert.equal((await conversionStatus(kv)).state, 'failed');
    broken = false;
    const again = await runConversion({ snapshot: SNAP, store, kv, opened: flaky, plan, resume: true });
    assert.equal(again.ok, true);
    // and a failed run can be undone instead
    const s2 = await newStore(), kv2 = newKv();
    broken = true;
    await runConversion({ snapshot: SNAP, store: s2, kv: kv2, opened: flaky, plan });
    assert.equal((await undoConversion({ store: s2, kv: kv2 })).ok, true);
    assert.equal((await s2.list('')).length, 0);
});

test('refusals write nothing: a running sync, a store that is not empty, a resume with another snapshot', async () => {
    const { plan, store, kv, opened } = await setup();
    assert.equal((await runConversion({ store, kv, opened, plan, snapshot: { verified: false } })).reason, 'no-snapshot', 'a backup file that was made must have passed its check');
    const r = await runConversion({ snapshot: SNAP, store, kv, opened, plan, isSyncRunning: () => true });
    assert.equal(r.reason, 'sync-running');
    assert.equal((await store.list('')).length, 0);
    assert.equal(await conversionStatus(kv), null);
    assert.equal((await undoConversion({ store, kv, isSyncRunning: () => true })).reason, 'sync-running');
    await store.write('Mine/Song/a.gp5', new Uint8Array([1]), { ifVersion: null });
    const n = await runConversion({ snapshot: SNAP, store, kv, opened, plan });
    assert.deepEqual([n.ok, n.reason, n.existing], [false, 'not-empty', 1]);
    assert.equal((await store.list('')).length, 1);
    assert.equal(await conversionStatus(kv), null);
    // resume with a manifest from another snapshot
    const fresh = await newStore();
    await kv.put(MANIFEST_KEY, { state: 'stopped', snapshot: { key: 'other' }, planned: [], preexisting: [] });
    assert.equal((await runConversion({ snapshot: SNAP, store: fresh, kv, opened, plan, resume: true })).reason, 'other-snapshot');
    assert.equal((await fresh.list('')).length, 0);
});

test('undo never touches a file the person added, and keeps a converted file that was changed since unless told to remove it', async () => {
    const { plan, store, kv, opened } = await setup();
    await runConversion({ snapshot: SNAP, store, kv, opened, plan });
    await store.write('My Band/My Song/take.mp3', new Uint8Array([7, 7]), { ifVersion: null });   // added later
    const sj = (await store.list('')).find((e) => e.path.endsWith('Blackbird/song.json'));
    await store.write(sj.path, new TextEncoder().encode('{"changed":true}'), { ifVersion: sj.version });   // changed later
    const up = await undoPlan({ store, kv });
    assert.deepEqual(up.addedSince, ['My Band/My Song/take.mp3']);
    assert.deepEqual(up.changed, [sj.path]);
    const u = await undoConversion({ store, kv });
    assert.equal(u.ok, true);
    assert.deepEqual(u.kept.map((k) => k.path), [sj.path]);
    assert.deepEqual((await store.list('')).map((e) => e.path).sort(), ['My Band/My Song/take.mp3', sj.path].sort());
    assert.equal(await conversionStatus(kv), null, 'what is left is the person\'s now');
    // with removeChanged the changed file goes too (the added one still stays)
    const s2 = await newStore(), kv2 = newKv();
    await runConversion({ snapshot: SNAP, store: s2, kv: kv2, opened, plan });
    const sj2 = (await s2.list('')).find((e) => e.path.endsWith('Blackbird/song.json'));
    await s2.write(sj2.path, new TextEncoder().encode('{"changed":true}'), { ifVersion: sj2.version });
    const u2 = await undoConversion({ store: s2, kv: kv2, removeChanged: true });
    assert.equal(u2.ok, true);
    assert.equal((await s2.list('')).length, 0);
});

test('a crashed run (manifest still running, nothing sealed) is undone from the plan alone, and an undo that stopped is finished by running it again', async () => {
    const { plan, store, kv, opened } = await setup();
    let seen = 0;
    await runConversion({ snapshot: SNAP, store, kv, opened, plan, shouldStop: () => ++seen > 4 });
    const m = await conversionStatus(kv);
    await kv.put(MANIFEST_KEY, { ...m, state: 'running', sealed: null });   // as if the page died before the end
    let stop = 0;
    const part = await undoConversion({ store, kv, shouldStop: () => ++stop > 1 });
    assert.equal(part.ok, false);
    assert.equal((await conversionStatus(kv)).state, 'undoing');
    assert.equal((await runConversion({ snapshot: SNAP, store, kv, opened, plan, resume: true })).reason, 'undo-unfinished');
    assert.equal((await undoConversion({ store, kv })).ok, true);
    assert.equal((await store.list('')).length, 0);
});

const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

test('the library hands the conversion its store and a device-local table only with the flag on; convert then undo through it empties the store and the lists', async () => {
    const fake = createFakeIndexedDb();
    const names = async () => (await fake.indexedDB.databases()).map((d) => d.name).sort();
    await noLibrary(async () => {   // a device that keeps no library
        const off = createFolderLibrary({ storage: flag(false), ...fake });
        assert.equal(await off.conversionContext(), null);
        assert.deepEqual(await names(), [], 'no library here: no database is opened');
    });
    const lib = createFolderLibrary({ storage: flag(true), ...fake, deviceId: 'dev' });
    const ctx = await lib.conversionContext();
    assert.equal(ctx.deviceId, 'dev');
    await ctx.kv.put('x', { a: 1 });
    assert.deepEqual(await ctx.kv.get('x'), { a: 1 });
    await ctx.kv.delete('x');
    assert.equal(await ctx.kv.get('x'), null);
    const { plan, opened } = await setup();
    const res = await runConversion({ snapshot: SNAP, store: ctx.store, kv: ctx.kv, opened, plan, deviceId: ctx.deviceId });
    assert.equal(res.ok, true);
    await lib.refresh();
    assert.equal(lib.listSongs().length, 6 + 1, 'six songs (one a slice) and one book are listed');
    // the manifest survives a refresh (a refresh saves the reconcile cache, which must leave other rows alone)
    assert.equal((await conversionStatus(ctx.kv)).state, 'done');
    assert.equal((await undoConversion({ store: ctx.store, kv: ctx.kv })).ok, true);
    await lib.refresh();
    assert.equal(lib.listSongs().length, 0);
    assert.equal((await ctx.store.list('')).length, 0);
    assert.equal(await conversionStatus(ctx.kv), null);
});

test('wiring by source: the row exists only with the flag on, a running sync and the sync screen are guarded, the snapshot is the old format without the tree', () => {
    const settings = src('utils/settingsPage.js');
    assert.match(settings, /const convertTask = taskRow\('convert', 'Convert this library'/, 'Convert is offered where there is a library (no flag)');
    assert.match(settings, /if \(m\?\.state !== 'done'\) convertTask\[0\]\.hidden = false/, 'and only until the conversion is done');
    assert.doesNotMatch(settings, /isFolderLibraryEnabled|Folder library \(preview\)/, 'the preview switch is gone');
    assert.match(settings, /if \(tab === 'convert'\) return \(await import\('\.\.\/conversionUi\.js'\)\)\.toggleConversionTask\(slot\)/);
    const ui = src('conversionUi.js');
    const mt = src('mtbackup.js');
    assert.match(ui, /if \(isSyncRunning\(\)\) \{ say\(S\.box, 'error', 'A sync is running\./);
    assert.match(ui, /holdSync\(fn\)/);
    assert.match(ui, /includeTree: false, spoolPacks: true, readOnly: true/);
    assert.doesNotMatch(ui, /Skip the snapshot|without a snapshot|viewSkip/, 'the snapshot cannot be skipped');
    assert.match(ui, /openLiveLibrary\(S\.deps/, 'the conversion reads the live library');
    // the snapshot writes nothing to the old library: no recents purge, no new pack id on a song (both found in the browser run)
    assert.match(mt, /readOnly = false, shouldStop = \(\) => false \} = \{\}\) \{\n    const records = await getAllLibraryData\(readOnly \? \{ purge: false \} : undefined\);/);
    assert.match(mt, /buildSongPack\(song, readOnly \? \{ readOnly: true \} : undefined\)/);
    assert.match(src('mpak.js'), /if \(!options\.readOnly && libSong\?\.id && !isPackId\(libSong\.id\) && libSong\.packId !== packId\)/);
    assert.match(src('libraryStore.js'), /if \(purge && idsToPurge\.length > 0\)/);
    assert.match(src('libraryStore.js'), /getRecents\(limit = MAX_RECENTS_LIMIT, \{ purge = true \} = \{\}\)/);
    assert.match(ui, /Nothing is read from the cloud or sent to it\. Your cloud copy of the library is not changed\./);
    assert.match(ui, /\['Copied from', 'The library on this device'\]/, 'the intro says the library on this device is what is copied');
    assert.doesNotMatch(ui, /button\('Undo|undo the conversion/i, 'undo is not offered');
    // a library kept in the cloud is told how the cloud moves, and the cloud is reached only through the prompt's opener
    assert.match(ui, /Your cloud library is moved to the new layout inside your cloud, once\./);
    assert.match(ui, /\(await import\('\.\/conversionPrompt\.js'\)\)\.openSyncLocation\(\)/);
    assert.doesNotMatch(ui, /googleDrive|packSync|saveFileToDrive|openSyncStore/, 'the screen talks to no cloud service itself');
    // its one sync is the last step: the folder library's own sync, confirmed, under the sync lock, after a conversion that finished
    assert.equal((ui.match(/syncTree\(/g) || []).length, 1);
    assert.match(ui, /runWithSyncLock\(\(\) => S\.lib\.syncTree\(place\.remote, \{ location: place\.location, confirmed: true, shouldStop: \(\) => S\.stop,/);
    assert.match(ui, /if \(res\.ok\) \{\n\s*window\.dispatchEvent\(new CustomEvent\('libraryDataChanged'\)\);\n\s*await sendToCloud\(S\);/);
    assert.match(src('syncUi.js'), /if \(isConversionBusy\(\)\) return showError\(/);
    assert.match(mt, /createMtBackup\(\{ onProgress = \(\) => \{\}, includeTree = true, spoolPacks = false, readOnly = false, shouldStop = \(\) => false \} = \{\}\)/, 'every option defaults to the old behaviour');
    assert.match(mt, /const folderLib = includeTree \? getFolderLibrary\(\) : null;/);
    assert.ok(!src('storage/libraryConversion.js').match(/localStorage|document\.|indexedDB/), 'the core touches no old store, DOM or browser storage');
});

import { packSignal, planPackBackupConversion, readPackScores, runPackBackupConversion, backupSource } from '../src/storage/packBackupConversion.js';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off
const TD = new TextDecoder();

test('packSignal: a tab with an origin came from a pack, a song with no pack id and no origin is loose files, a pack id without an origin cannot be told', () => {
    assert.equal(packSignal({ tabOptions: [{ origin: 'Band' }] }).kind, 'pack');
    assert.equal(packSignal({ tabOptions: [{ name: 'a.gp5' }] }).kind, 'loose');
    assert.equal(packSignal({ packId: 'x', tabOptions: [{ name: 'a.gp5' }] }).kind, 'ambiguous');
    assert.equal(packSignal({ packId: 'x', tabOptions: [{ origin: 'o' }] }).kind, 'pack');
    assert.equal(packSignal({ tabOptions: [] }).kind, 'loose');
});

test('packRule: the default copies every pack as it was; "loose" takes the score and the audio out of the pack into files with the recording in song.json; nothing else changes', async () => {
    const { opened, bookBytes } = await fixture({ songAudio: true });
    const scores = await readPackScores(opened);
    const pk = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores: scores });
    assert.equal(pk.counts.looseSongs, 0);
    assert.ok(pk.files.some((f) => f.kind === 'pack' && f.to.endsWith('Octavarium/Octavarium/Octavarium.mpak')));
    const ls = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores: scores, packRule: 'loose' });
    assert.equal(ls.files.filter((f) => f.kind === 'pack').length, 0, 'no .mpak is copied');
    assert.equal(ls.counts.looseSongs, 2);
    const score = ls.files.find((f) => f.kind === 'loose-score' && f.to.startsWith('Dream Theater/Octavarium/Octavarium/'));
    assert.match(score.to, /\/[^/]+\.gp5$/);
    assert.equal(score.sha256.length, 64);
    const octa = ls.songJson.find((j) => j.songId === 'p2').doc;
    assert.ok(octa.recordings.some((r) => r.sources[0].path === 'a.bin'), 'the recording is in song.json with a folder-relative file');
    assert.ok(ls.files.some((f) => f.kind === 'recording-audio' && f.to === 'Dream Theater/Octavarium/Octavarium/a.bin'));
    // run it: the score is the original file byte for byte (not a pack), and the song reads as a song with a loose score
    const store = await newStore();
    const res = await runPackBackupConversion(store, ls, backupSource(opened));
    assert.equal(res.ok, true, JSON.stringify(res.stopped));
    assert.equal(TD.decode(await store.read(score.to)), 'score two');
    const rec = await reconcile(store, {});
    const root = rec.roots.find((r) => r.path === 'Dream Theater/Octavarium/Octavarium');
    const { view } = await loadSongView(store, root, { readPack: createPackSummaryReader(), hashFile: async (p) => sha256(await store.read(p)) });
    assert.equal(view.scores.length, 1);
    assert.equal(view.scores[0].sources[0].kind, 'loose');
    assert.equal(view.problems?.length ?? 0, 0);
    // the book PDF and the slice do not follow the rule: a container is still a book, a slice still a slice
    assert.equal(ls.counts.books, 1);
    assert.equal(ls.counts.slices, 1);
    void bookBytes;
});

test('packRule "signals": songs the records can tell are decided by it, the ones they cannot go to `ambiguous` and are listed per song; the dry run says so', async () => {
    const { opened } = await fixture();
    const header = JSON.parse(JSON.stringify(opened.header));
    const p1 = header.library.songs.find((s) => s.id === 'p1');
    p1.packId = 'p1';                                    // carries a pack id, no tab names a pack: cannot be told
    const p2 = header.library.songs.find((s) => s.id === 'p2');
    p2.tabOptions[0].origin = 'Dream Theater';            // a pack import
    const scores = await readPackScores(opened);
    const plan = planPackBackupConversion(header, { deviceId: 'dev', packScores: scores, packRule: 'signals' });
    const by = Object.fromEntries(plan.rule.songs.map((x) => [x.songId, x]));
    assert.deepEqual([by.p1.signal, by.p1.decision], ['ambiguous', 'pack']);
    assert.deepEqual([by.p2.signal, by.p2.decision], ['pack', 'pack']);
    assert.equal(plan.counts.looseSongs, 0);
    const d = describeConversion(plan);
    assert.deepEqual(d.ambiguousList.map((x) => x.title), ['Blackbird']);
    assert.ok(!d.parked.some((l) => /told apart/.test(l)), 'an unclear song is not a warning: the counts and Save list say how it is stored');
    const loose = planPackBackupConversion(header, { deviceId: 'dev', packScores: scores, packRule: 'signals', ambiguous: 'loose' });
    assert.equal(loose.rule.songs.find((x) => x.songId === 'p1').decision, 'loose');
    assert.equal(loose.counts.looseSongs, 1);
    // a function decides too, and a manifest refuses a resume with another rule
    const fn = planPackBackupConversion(header, { deviceId: 'dev', packScores: scores, packRule: (s) => (s.id === 'p2' ? 'loose' : 'pack') });
    assert.deepEqual(fn.rule.songs.filter((x) => x.decision === 'loose').map((x) => x.songId), ['p2']);
    const st = await newStore(), kv = newKv();
    let n = 0;
    await runConversion({ snapshot: SNAP, store: st, kv, opened, plan, rule: { packRule: 'signals', ambiguous: 'pack' }, shouldStop: () => ++n > 2 });
    assert.equal((await runConversion({ snapshot: SNAP, store: st, kv, opened, plan, rule: { packRule: 'loose', ambiguous: 'pack' }, resume: true })).reason, 'other-rule');
});

test('recordings of an album container whose album has no song of that title are not carried and the dry run names each file with its size; with the song they attach to it', async () => {
    const { opened } = await fixture();
    const header = JSON.parse(JSON.stringify(opened.header));
    header.library.songs = header.library.songs.filter((s) => s.id !== 'p2');
    header.packs = header.packs.filter((p) => p.packId !== 'p2');
    const scores = await readPackScores(opened);
    const plan = planPackBackupConversion(header, { deviceId: 'dev', packScores: scores });
    assert.equal(plan.parked.length, 1);
    assert.deepEqual(plan.parked[0].items, [{ id: 'r1', label: '', files: [{ name: 'a.bin', size: 5000 }], videos: 0 }]);
    assert.equal(plan.songJson.some((j) => j.path === 'Dream Theater/Octavarium/Octavarium/song.json'), false, 'no song folder is made for them');
    assert.equal(plan.files.some((f) => f.kind === 'recording-audio'), false);
    const d = describeConversion(plan);
    assert.ok(d.parked.includes('Not carried: r1 from the album container Octavarium (a.bin · 5 KB). The album has no song of that title to take it.'), d.parked.join('\n'));
    assert.equal(d.parked.filter((l) => /the pack of container/.test(l)).length, 0, 'the planner\'s own note is not repeated');
    assert.ok(describeConversion(plan, { audit: { audioTotal: 3, placed: 3, unplaced: [], clashes: [] } }).summary.includes('2 audio files of 3 in your library go to their songs.'), 'the set-aside file is not counted as carried');
    // the song exists: the recording attaches to it, nothing is parked
    const withSong = planPackBackupConversion(opened.header, { deviceId: 'dev', packScores: scores });
    assert.equal(withSong.parked.length, 0);
});

test('conversionReportText lists every song with a pack, grouped by how it was added, with the decision and why', () => {
    const plan = { rule: { mode: 'signals', songs: [
        { title: 'Zeta', artist: 'B', signal: 'pack', why: 'a tab records the pack it came from', decision: 'pack' },
        { title: 'Alpha', artist: 'A', signal: 'ambiguous', why: 'it has a pack id but no tab names a pack', decision: 'pack' },
        { title: 'Mid', artist: '', signal: 'loose', why: 'it has no pack id and no tab names a pack', decision: 'loose' },
    ] } };
    const d = { summary: ['3 songs will get a folder.'], parked: ['Not carried: x.'], blockers: [] };
    const text = conversionReportText(plan, d, { when: 'now', snapshot: 'snap.mtbackup' });
    assert.match(text, /How songs are stored: By how each song was added/);
    assert.match(text, /Snapshot: snap\.mtbackup/);
    assert.ok(text.indexOf('No record of how it was added (1)') < text.indexOf('Came from a pack (1)'));
    assert.ok(text.indexOf('Came from a pack (1)') < text.indexOf('Added as files (1)'));
    assert.match(text, /- Alpha · A\tPack\tit has a pack id but no tab names a pack/);
    assert.match(text, /- Mid\tLoose files\t/);
    assert.match(text, /Not carried, or named differently\n- Not carried: x\./);
    assert.doesNotMatch(text, /Cannot start/);
});

test('a backup file is offered, not required: a conversion without one runs and remembers that none was saved', async () => {
    const { plan, store, kv, opened } = await setup();
    const out = await runConversion({ store, kv, opened, plan });
    assert.equal(out.ok, true, JSON.stringify(out));
    const m = await conversionStatus(kv);
    assert.equal(m.snapshot.saved, 'none');
    assert.equal((await undoConversion({ store, kv })).ok, true, 'undo works the same');
});

test('the conversion records how sending the library to the cloud went, for the done screen', async () => {
    const { noteCloudSync, conversionStatus, MANIFEST_KEY } = await import('../src/storage/libraryConversion.js');
    const m = new Map([[MANIFEST_KEY, { state: 'done', counts: {} }]]);
    const kv = { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
    await noteCloudSync(kv, { state: 'partly', failed: 2, where: 'your Google Drive' });
    assert.deepEqual((await conversionStatus(kv)).cloudSync, { state: 'partly', failed: 2, where: 'your Google Drive' });
    assert.equal((await conversionStatus(kv)).state, 'done', 'nothing else in the manifest changes');
});

test('the done screens offer to remove the old library, from this device and from the cloud, with the same confirms as Settings', async () => {
    const fs = await import('node:fs');
    const src = (p) => fs.readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
    const ui = src('conversionUi.js'), dl = src('conversionDownloadUi.js');
    assert.match(ui, /offers,\n\s*actions\(S\.prompt \? button\('Open your library'/);
    assert.match(ui, /oldLibraryOffers\(S, offers\);/);
    assert.match(dl, /H\.offers\(S, offers\);/);
    // the cloud one only when its own checks pass (marker, songs and SoundFonts in place), and the cloud before this device, which restarts the app
    assert.match(ui, /const st = await \(await import\('\.\/oldLayoutRemovalUi\.js'\)\)\.oldLayoutStatus\(S\.lib\); if \(st\.ok\) cloud = st;/);
    assert.match(ui, /remove it from \$\{where\} first/);
    // the Settings rows and the done screens draw the same confirm
    assert.match(src('oldLibraryRemovalUi.js'), /await showOldLibraryRemoval\(box, \{ keep: \(\) => setTaskOpenState\(null\) \}\);/);
    assert.match(src('oldLayoutRemovalUi.js'), /showOldLayoutRemoval\(box, st, \{ keep: \(\) => setTaskOpenState\(null\) \}\);/);
    assert.doesNotMatch(src('oldLibraryRemovalUi.js'), /Undo conversion/);
});
