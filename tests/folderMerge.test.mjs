// Run with: node --test tests/folderMerge.test.mjs
// Merging two albums or two artists of the folder library (storage/folderMerge.js, folderLibrary.planMerge / applyMerge).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson, readSongJson } from '../src/storage/songJson.js';
import { saveSetlist, listRecords, pin, readPins } from '../src/storage/libraryRecords.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const json = (extra) => ({ base: null, next: { ...newSongJson(), ...extra } });

test('merge albums: moves unique songs, combines colliding songs, and updates setlists', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Band/Old Album/Unique Song/a.gp5', u8('u1'));
    await s.write('Band/Old Album/Shared Song/from.gp5', u8('from'));
    await saveSongJson(s, 'Band/Old Album/Shared Song', json({ song: { trackNumber: 2 } }));
    await s.write('Band/New Album/Shared Song/to.gp5', u8('to'));
    await saveSongJson(s, 'Band/New Album/Shared Song', json({ song: { year: 1995 } }));
    await saveSetlist(s, 'set1', (d) => {
        d.name = 'Set';
        d.entries = [
            { id: 'e1', path: 'Band/Old Album/Unique Song', sha256: null },
            { id: 'e2', path: 'Band/Old Album/Shared Song', sha256: null },
        ];
        return d;
    });
    s.close();

    const lib = createFolderLibrary({ storage: { getItem: () => null }, deviceId: 'd', ...fake });
    await lib.refresh();
    const plan = await lib.planMerge('Band/Old Album', 'Band/New Album');
    assert.equal(plan.ok, true);
    assert.equal(plan.moves.length, 1);
    assert.equal(plan.combines.length, 1);
    assert.equal((await lib.applyMerge(plan)).reason, 'not-confirmed');

    const res = await lib.applyMerge(plan, { confirmed: true, typed: { names: { artist: 'Band', album: 'New Album' } } });
    assert.equal(res.ok, true);
    assert.deepEqual(
        lib.listSongs().map((v) => v.path).sort(),
        ['Band/New Album/Shared Song', 'Band/New Album/Unique Song'],
    );

    const t = createIndexedDbStore(fake);
    await t.open({});
    assert.ok(await t.stat('Band/New Album/Shared Song/from.gp5'));
    assert.ok(await t.stat('Band/New Album/Shared Song/to.gp5'));
    const sharedDoc = (await readSongJson(t, 'Band/New Album/Shared Song')).doc;
    assert.deepEqual(sharedDoc.song, { year: 1995, trackNumber: 2 });
    const entries = (await listRecords(t, 'setlist')).records[0].doc.entries;
    assert.deepEqual(entries.map((e) => e.path), ['Band/New Album/Unique Song', 'Band/New Album/Shared Song']);
    t.close();
});

test('merge artists: moves unique albums, merges colliding albums, combines colliding songs, and moves artist pin', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Old Band/Solo Album/Tune/a.gp5', u8('solo'));
    await s.write('Old Band/Shared Album/New Track/a.gp5', u8('new'));
    await s.write('Old Band/Shared Album/Same Track/a.gp5', u8('same-from'));
    await s.write('New Band/Shared Album/Same Track/b.gp5', u8('same-to'));
    await pin(s, { kind: 'artist', name: 'Old Band' });
    await saveSetlist(s, 'set1', (d) => {
        d.name = 'Set';
        d.entries = [
            { id: 'e1', path: 'Old Band/Solo Album/Tune', sha256: null },
            { id: 'e2', path: 'Old Band/Shared Album/Same Track', sha256: null },
        ];
        return d;
    });
    s.close();

    const lib = createFolderLibrary({ storage: { getItem: () => null }, deviceId: 'd', ...fake });
    await lib.refresh();
    const plan = await lib.planMerge('Old Band', 'New Band');
    assert.equal(plan.ok, true);
    assert.equal(plan.combineCount, 1);

    const res = await lib.applyMerge(plan, { confirmed: true, typed: { names: { artist: 'New Band' } } });
    assert.equal(res.ok, true);
    assert.deepEqual(
        lib.listSongs().map((v) => v.path).sort(),
        ['New Band/Shared Album/New Track', 'New Band/Shared Album/Same Track', 'New Band/Solo Album/Tune'],
    );

    const t = createIndexedDbStore(fake);
    await t.open({});
    const pins = await readPins(t);
    assert.deepEqual(pins.artists, ['New Band']);
    const entries = (await listRecords(t, 'setlist')).records[0].doc.entries;
    assert.deepEqual(entries.map((e) => e.path), ['New Band/Solo Album/Tune', 'New Band/Shared Album/Same Track']);
    t.close();
});

test('merge refusals: same path, Custom Music, _library, and missing target', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write('Band/Album/Tune/a.gp5', u8('1'));
    s.close();

    const lib = createFolderLibrary({ storage: { getItem: () => null }, deviceId: 'd', ...fake });
    await lib.refresh();
    assert.equal((await lib.planMerge('Band', 'Band')).problems.includes('same-path'), true);
    assert.equal((await lib.planMerge('Band', 'Custom Music')).problems.includes('reserved'), true);
    assert.equal((await lib.planMerge('Band', '_library')).problems.includes('reserved'), true);
    assert.equal((await lib.planMerge('Band', 'Missing Band')).problems.includes('nothing-there'), true);
});
