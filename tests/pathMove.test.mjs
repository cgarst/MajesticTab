// Run with: node --test tests/pathMove.test.mjs
// The confirmed rename, move and delete writer (storage/pathMove.js, folderLibraryMove.js, folderLibrary planMove/applyMove/enrichMove/planDelete/applyDelete): plans, refusals,
// verified moves with rollback, references that follow, and the flag-off contract. Over a fake IndexedDB library and the memory store.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createNativeFolderStore } from '../src/storage/folderStore.js';
import { nodeTauriFs } from './storage/fakes.mjs';
import { runTreeSync } from '../src/storage/treeSync.js';
import { runFolderDelete } from '../src/storage/pathMove.js';
import { followMove } from '../src/folderLibraryMove.js';
import { createFolderLibrary } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { saveSongJson, newSongJson, readSongJson } from '../src/storage/songJson.js';
import { saveSetlist, recordOpen, pin, readPins, listRecords, keepFile, readIgnored, readAllRecents } from '../src/storage/libraryRecords.js';
import { readTombstones } from '../src/storage/libraryTombstones.js';
import { planFolderMove, planFolderDelete, runFolderMove, rewritePath, rewriteDeviceKey, rewriteEntries, isInside } from '../src/storage/pathMove.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const T = 'Band/Album/Tune';
const DEVICE = 'd-test';

async function setup({ files = {} } = {}) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const all = { [`${T}/Tune.gp5`]: 'score', [`${T}/Tune.flac`]: 'audio', [`${T}/sync/x.json`]: '{}', 'Band/Album/Other/Other.gp5': 'other score', 'Band/Single/One/One.gp5': 'one', 'Solo/Rec/Take/Take.gp5': 'take', ...files };
    for (const [p, v] of Object.entries(all)) await s.write(p, u8(v));
    await saveSongJson(s, T, { base: null, next: { ...newSongJson(), pinned: true } });
    await saveSetlist(s, 'set1', (d) => { d.name = 'Set'; d.entries = [{ id: 'e1', path: T, sha256: null }, { id: 'e2', path: 'Band/Album/Other', sha256: null }]; return d; });
    await recordOpen(s, DEVICE, { path: T, sha256: null });
    await recordOpen(s, 'd-other', { path: T, sha256: null });
    await pin(s, { kind: 'artist', name: 'Band' });
    s.close();
    const lib = createFolderLibrary({ storage: flag(true), deviceId: DEVICE, ...fake });
    await lib.refresh();
    const peek = async () => { const t = createIndexedDbStore(fake); await t.open({}); return t; };
    return { lib, fake, peek };
}
const paths = async (peek) => (await (await peek()).list('')).map((e) => e.path).filter((p) => !p.startsWith('_library/')).sort();

test('flag off: no call opens anything and every one answers null', async () => {
    const lib = createFolderLibrary({ storage: flag(false), indexedDB: { open() { throw new Error('opened'); } } });
    assert.equal(await lib.planMove(T, 'a/b/c'), null);
    assert.equal(await lib.applyMove({}, { confirmed: true }), null);
    assert.equal(await lib.enrichMove(T, 'a/b/c'), null);
    assert.equal(await lib.planDelete(T), null);
    assert.equal(await lib.applyDelete({}, { confirmed: true }), null);
});

test('plan: a song move lists each file with its new path and writes nothing', async () => {
    const { lib, peek } = await setup();
    const before = await paths(peek);
    const plan = await lib.planMove(T, 'Band/Real Album/Tune');
    assert.equal(plan.ok, true);
    assert.equal(plan.level, 'song');
    assert.equal(plan.count, 4);
    assert.deepEqual(plan.songs, [T]);
    assert.ok(plan.files.every((f) => f.to.startsWith('Band/Real Album/Tune/')));
    assert.deepEqual(await paths(peek), before);
});

test('plan refusals: same path, into itself, in the way, a bad name, a wrong depth, a reserved name, nothing there', async () => {
    const { lib } = await setup();
    assert.deepEqual((await lib.planMove(T, T)).problems, ['same-path']);
    assert.ok((await lib.planMove('Band/Album', 'Band/Album/Inner')).problems.includes('depth'));
    assert.ok((await lib.planMove(T, 'Band/Album/Other')).problems.includes('exists'));
    assert.ok((await lib.planMove(T, 'Band/Album/Bad:Name')).problems.some((p) => p.startsWith('name:')));
    assert.ok((await lib.planMove(T, 'Band/Tune')).problems.includes('depth'));
    assert.ok((await lib.planMove(T, '_library/Album/Tune')).problems.includes('reserved'));
    assert.ok((await lib.planMove('No/Such/Song', 'No/Such/Other')).problems.includes('nothing-there'));
    const plan = await lib.planMove(T, 'Band/Album/Other');
    assert.deepEqual(plan.files, [], 'a refused plan has no moves');
});

test('plan: a typed artist joins the existing folder spelling; a file at an ancestor path is refused', async () => {
    const { lib } = await setup({ files: { 'Band/Single.txt': 'a file named like an album' } });
    const plan = await lib.planMove(T, 'band/New Album/Tune');
    assert.equal(plan.ok, true);
    assert.equal(plan.to, 'Band/New Album/Tune', 'the existing "Band" spelling is kept');
    const bad = await lib.planMove(T, 'Band/Single.txt/Tune');
    assert.ok(bad.problems.includes('parent-is-file'));
});

test('a book folder is refused', () => {
    const plan = planFolderMove({ files: [{ path: 'Band/Book/book.json', size: 1, version: 'v1' }], roots: [{ path: 'Band/Book', kind: 'book' }], from: 'Band/Book', to: 'Band/Book2' });
    assert.deepEqual(plan.problems, ['book']);
});

test('apply: needs confirmed true; nothing moves without it', async () => {
    const { lib, peek } = await setup();
    const before = await paths(peek);
    const plan = await lib.planMove(T, 'Band/Real Album/Tune');
    const out = await lib.applyMove(plan, { confirmed: false });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'not-confirmed');
    assert.deepEqual(await paths(peek), before);
});

test('apply: the song moves with all its files, song.json and its pin come along, the old folder is gone and the tree is read again', async () => {
    const { lib, peek } = await setup();
    const out = await lib.applyMove(await lib.planMove(T, 'Band/Real Album/Tune'), { confirmed: true });
    assert.equal(out.ok, true);
    assert.deepEqual(out.warnings, []);
    const got = await paths(peek);
    assert.ok(!got.some((p) => p.startsWith(`${T}/`)));
    for (const f of ['Tune.gp5', 'Tune.flac', 'sync/x.json', 'song.json']) assert.ok(got.includes(`Band/Real Album/Tune/${f}`), f);
    assert.equal(lib.getSong(T), null);
    assert.equal(lib.getSong('Band/Real Album/Tune').pinned, true, 'the pin travelled in song.json');
    assert.ok(out.changes.some((c) => c.path === `${T}/Tune.gp5` && c.to === 'Band/Real Album/Tune/Tune.gp5'), 'the files are listed for the sync report');
});

test('apply: setlist entries and this device\'s recents follow; another device\'s recents are not edited; the old song path gets a tombstone', async () => {
    const { lib, peek } = await setup();
    const out = await lib.applyMove(await lib.planMove(T, 'Band/Real Album/Tune'), { confirmed: true });
    assert.deepEqual(out.updated, { setlists: 1, recents: 1, kept: 0, pins: 0, tombstones: 1 });
    const t = await peek();
    const set = (await listRecords(t, 'setlist')).records[0].doc;
    assert.deepEqual(set.entries.map((e) => e.path), ['Band/Real Album/Tune', 'Band/Album/Other']);
    const recents = (await listRecords(t, 'recents')).records;
    assert.deepEqual(recents.find((r) => r.doc.device === DEVICE).doc.entries.map((e) => e.path), ['Band/Real Album/Tune']);
    assert.deepEqual(recents.find((r) => r.doc.device === 'd-other').doc.entries.map((e) => e.path), [T], 'other devices\' files are never edited');
    assert.deepEqual((await readTombstones(t)).docs.map((d) => d.path), [T]);
});

test('apply: an album move moves every song in it and rewrites paths below the folder; a tombstone for each song', async () => {
    const { lib, peek } = await setup();
    const out = await lib.applyMove(await lib.planMove('Band/Album', 'Band/Renamed'), { confirmed: true });
    assert.equal(out.ok, true);
    assert.equal(out.updated.tombstones, 2);
    const set = (await listRecords(await peek(), 'setlist')).records[0].doc;
    assert.deepEqual(set.entries.map((e) => e.path), ['Band/Renamed/Tune', 'Band/Renamed/Other']);
    assert.ok(lib.getSong('Band/Renamed/Other'));
    assert.equal(lib.getSong('Band/Album/Other'), null);
});

test('apply: an artist folder rename moves the artist\'s pin to the new name', async () => {
    const { lib, peek } = await setup();
    const out = await lib.applyMove(await lib.planMove('Band', 'The Band'), { confirmed: true });
    assert.equal(out.ok, true);
    assert.equal(out.updated.pins, 1);
    assert.deepEqual((await readPins(await peek())).artists, ['The Band']);
});

test('apply: a case-only rename keeps the song (no tombstone, pin and records stay)', async () => {
    const { lib, peek } = await setup();
    const out = await lib.applyMove(await lib.planMove('Band', 'BAND'), { confirmed: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.updated.tombstones, 0);
    assert.equal(out.updated.pins, 0);
    assert.deepEqual((await readTombstones(await peek())).docs, []);
    assert.ok(lib.getSong('BAND/Album/Tune'));
});

test('apply: kept (ignored) files under the folder follow it', async () => {
    const { lib, peek } = await setup();
    const t0 = await peek();
    await keepFile(t0, 'Band/Album/notes.txt', 5);
    const out = await lib.applyMove(await lib.planMove('Band/Album', 'Band/Renamed'), { confirmed: true });
    assert.equal(out.updated.kept, 1);
    assert.deepEqual((await readIgnored(await peek())).items, [{ path: 'Band/Renamed/notes.txt', size: 5 }]);
});

test('apply: a file changed after the plan stops the move before anything moves', async () => {
    const { lib, peek } = await setup();
    const plan = await lib.planMove(T, 'Band/Real Album/Tune');
    const t = await peek();
    await t.write(`${T}/Tune.gp5`, u8('edited meanwhile'));
    const before = await paths(peek);
    const out = await lib.applyMove(plan, { confirmed: true });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'changed');
    assert.deepEqual(await paths(peek), before);
});

test('apply: a target that appeared after the plan is never overwritten and nothing moves', async () => {
    const { lib, peek } = await setup();
    const plan = await lib.planMove(T, 'Band/Real Album/Tune');
    const t = await peek();
    await t.write('Band/Real Album/Tune/Tune.flac', u8('someone else'));
    const before = await paths(peek);
    const out = await lib.applyMove(plan, { confirmed: true });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'exists');
    assert.deepEqual(await paths(peek), before);
    assert.equal(new TextDecoder().decode(await t.read('Band/Real Album/Tune/Tune.flac')), 'someone else');
});

test('a failed move puts back what it moved, loses nothing, and writes no references', async () => {
    const store = createMemoryStore({ capabilities: { move: false } });
    await store.open({ create: true });
    for (const [p, v] of Object.entries({ 'A/B/S/one.flac': 'one', 'A/B/S/two.flac': 'two', 'A/B/S/three.flac': 'three' })) await store.write(p, u8(v));
    const plan = planFolderMove({ files: await store.list('A/B/S/'), roots: [{ path: 'A/B/S', kind: 'song' }], from: 'A/B/S', to: 'A/B/T' });
    const real = store.write.bind(store);
    let n = 0;
    store.write = async (p, b, o) => { if (p.startsWith('A/B/T/') && ++n === 3) throw new Error('disk full'); return real(p, b, o); };
    const out = await runFolderMove(store, plan, { confirmed: true });
    assert.equal(out.ok, false);
    assert.equal(out.rolledBack, true);
    assert.deepEqual((await store.list('')).map((e) => e.path).sort(), ['A/B/S/one.flac', 'A/B/S/three.flac', 'A/B/S/two.flac']);
});

test('enrichMove: moves the folder without asking when the plan is clean, and changes nothing when it is not', async () => {
    const { lib, peek } = await setup({ files: { 'Band/Unknown Album/Song/Song.gp5': 'x' } });
    const ok = await lib.enrichMove('Band/Unknown Album/Song', 'Band/Real Album/Song');
    assert.equal(ok.ok, true);
    assert.ok(lib.getSong('Band/Real Album/Song'));
    const before = await paths(peek);
    const blocked = await lib.enrichMove('Band/Real Album/Song', 'Band/Album/Tune');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'plan');
    assert.deepEqual(await paths(peek), before);
});

test('delete: plan lists the folder (song.json last) and counts packs; refuses a book, a folder with other songs and a non-song', async () => {
    const { lib } = await setup({ files: { [`${T}/Tune.mpak`]: 'pack' } });
    const plan = await lib.planDelete(T);
    assert.equal(plan.ok, true);
    assert.equal(plan.packs, 1);
    assert.equal(plan.files.at(-1).path, `${T}/song.json`);
    assert.ok((await lib.planDelete('Band/Album')).problems.includes('holds-other-songs') || (await lib.planDelete('Band/Album')).problems.includes('not-a-song'));
    assert.ok((await lib.planDelete('No/Such/Song')).problems.includes('nothing-there'));
});

test('delete: needs confirmed true; then writes the tombstone first, removes every file and the song leaves the library', async () => {
    const { lib, peek } = await setup();
    const plan = await lib.planDelete(T);
    const before = await paths(peek);
    assert.equal((await lib.applyDelete(plan, { confirmed: false })).reason, 'not-confirmed');
    assert.deepEqual(await paths(peek), before);
    const out = await lib.applyDelete(plan, { confirmed: true });
    assert.equal(out.ok, true);
    assert.equal(out.deleted.length, 4);
    assert.ok(!(await paths(peek)).some((p) => p.startsWith(`${T}/`)));
    assert.deepEqual((await readTombstones(await peek())).docs.map((d) => d.path), [T]);
    assert.equal(lib.getSong(T), null);
});

test('delete: a file changed after the plan keeps the whole song and leaves no tombstone', async () => {
    const { lib, peek } = await setup();
    const plan = await lib.planDelete(T);
    await (await peek()).write(`${T}/Tune.flac`, u8('edited'));
    const out = await lib.applyDelete(plan, { confirmed: true });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'changed');
    assert.equal(out.deleted.length, 0);
    assert.ok((await paths(peek)).includes(`${T}/Tune.flac`));
    assert.deepEqual((await readTombstones(await peek())).docs, []);
});

test('delete: a failure part-way stops, keeps song.json and reports what is left', async () => {
    const store = createMemoryStore();
    await store.open({ create: true });
    for (const p of ['A/B/S/one.flac', 'A/B/S/two.flac', 'A/B/S/song.json']) await store.write(p, u8('x'));
    const { runFolderDelete } = await import('../src/storage/pathMove.js');
    const roots = [{ path: 'A/B/S', kind: 'song' }];
    const plan = planFolderDelete({ files: await store.list('A/B/S/'), roots, path: 'A/B/S' });
    const real = store.delete.bind(store);
    store.delete = async (p, o) => { if (p === 'A/B/S/two.flac') throw new Error('locked'); return real(p, o); };
    const out = await runFolderDelete(store, plan, { confirmed: true });
    assert.equal(out.ok, false);
    assert.deepEqual(out.deleted, ['A/B/S/one.flac']);
    assert.deepEqual(out.kept, ['A/B/S/two.flac', 'A/B/S/song.json']);
});

test('references: path rewrite is by whole segments; device keys and resume keys follow', () => {
    assert.equal(rewritePath('Band/Album/Tune', 'Band/Album', 'Band/New'), 'Band/New/Tune');
    assert.equal(rewritePath('Band/Album 2/Tune', 'Band/Album', 'Band/New'), null);
    assert.equal(isInside('band/album', 'Band/Album'), true);
    assert.equal(rewriteDeviceKey(`stem_levels_folderlib~${encodeURIComponent(T)}|abc Band - Tune`, T, 'Band/X/Tune'), `stem_levels_folderlib~${encodeURIComponent('Band/X/Tune')}|abc Band - Tune`);
    assert.equal(rewriteDeviceKey(`stem_levels_folderlib~${encodeURIComponent(T)}|abc`, 'Band/Album', 'Band/Y'), `stem_levels_folderlib~${encodeURIComponent('Band/Y/Tune')}|abc`);
    assert.equal(rewriteDeviceKey(`resume_${T}`, T, 'Band/X/Tune'), 'resume_Band/X/Tune');
    assert.equal(rewriteDeviceKey('resume_Other/Album/Tune', T, 'Band/X/Tune'), null);
    assert.equal(rewriteDeviceKey('rec_meta_unrelated', T, 'x/y/z'), null);
    const doc = { entries: [{ id: 'a', path: T }, { id: 'b', path: 'Z/Y/X' }] };
    assert.equal(rewriteEntries(doc, T, 'Q/R/S'), 1);
});

test('a change of capitalization only renames the folder on a disk that ignores case', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-case-'));
    try {
        const s = createNativeFolderStore(dir, { fs: nodeTauriFs, rootName: null });
        await s.open({ create: true });
        const from = 'Band/Album/the tune';
        await s.write(`${from}/a.gp5`, u8('score'));
        await s.write(`${from}/sync/x.json`, u8('{}'));
        const plan = planFolderMove({ files: await s.list(`${from}/`), roots: [{ path: from, kind: 'song' }], from, to: 'Band/Album/The Tune' });
        assert.equal((await runFolderMove(s, plan, { confirmed: true })).ok, true);
        assert.deepEqual(await fsp.readdir(path.join(dir, 'Band/Album')), ['The Tune']);
        assert.deepEqual((await s.list('')).map((e) => e.path).sort(), ['Band/Album/The Tune/a.gp5', 'Band/Album/The Tune/sync/x.json']);
    } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('a title the folder cannot hold as typed is kept in song.json', async () => {
    const { lib } = await setup();
    assert.equal((await lib.setSongFacts(T, { names: { title: 'Tune?', artist: 'Band', album: 'Album' } })).ok, true);
    assert.equal(lib.getSong(T).title, 'Tune?');
});

test('a song renamed onto a path that was deleted before still syncs, and so does a rename back', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-sync-'));
    try {
        const open = async (name) => { const s = createNativeFolderStore(path.join(dir, name), { fs: nodeTauriFs, rootName: null }); await s.open({ create: true }); return s; };
        const local = await open('device'), remote = await open('cloud');
        let baseline;
        const sync = async () => { baseline = (await runTreeSync({ local, remote, baseline, confirmed: true })).baseline; };
        const songs = async (s) => (await s.list('')).map((e) => e.path).filter((p) => !p.startsWith('_library/')).sort();
        const move = async (from, to) => {
            const plan = planFolderMove({ files: await local.list(`${from}/`), roots: [{ path: from, kind: 'song' }], from, to });
            assert.equal((await runFolderMove(local, plan, { confirmed: true })).ok, true);
            await followMove(local, { from, to, songs: [from], deviceId: DEVICE });
        };
        await local.write('Band/Album/Empty/song.json', u8('{"empty":true}'));
        await local.write('Band/Album/Wrong/a.gp5', u8('score'));
        await sync();
        await new Promise((r) => setTimeout(r, 20));
        const del = planFolderDelete({ files: await local.list('Band/Album/Empty/'), roots: [{ path: 'Band/Album/Empty', kind: 'song' }], path: 'Band/Album/Empty' });
        assert.equal((await runFolderDelete(local, del, { confirmed: true })).ok, true);
        await sync();
        for (const [from, to] of [['Band/Album/Wrong', 'Band/Album/Empty'], ['Band/Album/Empty', 'Band/Album/Wrong'], ['Band/Album/Wrong', 'Band/Album/Empty']]) {
            await new Promise((r) => setTimeout(r, 20));
            await move(from, to);
            await sync();
            assert.deepEqual(await songs(remote), [`${to}/a.gp5`], `cloud after ${from} -> ${to}`);
        }
        // a device that never saw any of it gets the song
        const other = await open('other');
        await runTreeSync({ local: other, remote, confirmed: true });
        assert.deepEqual(await songs(other), ['Band/Album/Empty/a.gp5']);
    } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});
