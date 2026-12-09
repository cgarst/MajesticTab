// Run with: node --test tests/bulkImportDedupe.test.mjs
// Bulk import and files the library already has (bulkImport/dedupe.js), and replacing a tab with its newer version, over the
// real folder library and a fake IndexedDB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { readSongJson } from '../src/storage/songJson.js';
import { libraryHashes, libraryPacks, packFolderOf, songHolds, changedTab, changedPack } from '../src/bulkImport/dedupe.js';
import { sha256 } from '../src/mpak/core/index.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const noPack = async () => { throw new Error('no pack'); };
const SONG = 'Band/Album/Tune';

test('the same bytes are known, a changed file is a replacement, and replacing keeps what the tab had', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const old = await sha256(u8('version one'));
    await s.write(`${SONG}/Tune.gp5`, u8('version one'));
    await s.write(`${SONG}/sync/v.json`, u8('{"version":1,"anchorType":"bar","points":[]}'));
    await s.write(`${SONG}/song.json`, u8(JSON.stringify({
        format: 'majestictab_song', version: 1, tabs: { [old]: { label: 'Tune.gp5' } }, defaultTab: old,
        recordings: [{ id: 'v', role: 'original', sources: [{ type: 'youtube', videoId: 'abc' }] }], sync: [{ recording: 'v', score: old, file: 'sync/v.json' }],
    })));
    s.close();
    const lib = createFolderLibrary({ storage: { getItem: () => null }, ...fake, readPack: noPack });
    await lib.refresh();

    const view = lib.getSong(SONG);
    assert.equal(libraryHashes(lib.listSongs()).get(old)?.path, SONG);
    const next = await sha256(u8('version two'));
    assert.equal(changedTab(view, 'Tune.gp5', old), null, 'the same bytes are no change');
    assert.equal(changedTab(view, 'Other.gp5', next), null, 'another name is another tab');
    assert.deepEqual(changedTab(view, 'tune.gp5', next), { path: SONG, rel: 'Tune.gp5' });

    const out = await lib.replaceScore(SONG, { rel: 'Tune.gp5', data: u8('version two') });
    assert.deepEqual([out.ok, out.changed, out.sha256], [true, true, next]);
    const after = lib.getSong(SONG);
    assert.deepEqual(after.scores.map((x) => x.sha256), [next]);
    assert.equal(after.defaultTab, next);
    assert.equal(after.recordings.find((r) => r.id === 'v').syncs[0].score, next);
    const check = createIndexedDbStore(fake);
    await check.open({});
    assert.deepEqual((await readSongJson(check, SONG)).doc.tabs, { [next]: { label: 'Tune.gp5' } });
});

test('a pack is known by name and size, a changed one is a replacement, and its audio is what the song holds', async () => {
    const table = { 'Band/Album/Tune/Band - Tune.mpak': { size: 100, version: 'cloud-only:1' } };
    const packs = libraryPacks(table);
    assert.equal(packFolderOf(packs, 'band - tune.mpak', 100), 'Band/Album/Tune');
    assert.equal(packFolderOf(packs, 'Band - Tune.mpak', 101), null);
    assert.deepEqual(changedPack(table, 'Band/Album/Tune', 'Band - Tune.mpak', 101), { path: 'Band/Album/Tune', rel: 'Band - Tune.mpak', pack: true });
    assert.equal(changedPack(table, 'Band/Album/Tune', 'Band - Tune.mpak', 100), null);
    assert.equal(changedPack(table, 'Band/Album/Tune', 'Other.mpak', 101), null);

    const holds = songHolds({ recordings: [{ id: 'r', sources: [{ type: 'file', path: 'audio/a.m4a', size: 5 }], syncs: [{}] }] });
    assert.equal(await holds.isSameFile({ size: 5 }), 'r');
    assert.equal(await holds.isSameFile({ size: 6 }), null);
    assert.equal(holds.hasSync(null, { kind: 'local', audioId: 'r' }), true);
});
