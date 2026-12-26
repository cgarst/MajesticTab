// The pack index in song.json holds stubs of sync maps; the points come back from the pack.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from './helpers/memoryStore.js';
import { buildMpak, concatParts, sha256 } from '../src/mpak/core/index.js';
import { slimSummary, readPackSummary, packSummaryOfBytes, readViewSyncs, applySyncs, viewWithSyncs, syncKey, isSyncStub } from '../src/storage/packSyncs.js';
import { putSongIndex, mergeSongJson, newSongJson, serializeSongJson } from '../src/storage/songJson.js';
import { checkSyncData, buildSongView } from '../src/storage/songFolderMerge.js';

const data = (ms) => ({ version: 1, recording: 'r1', score: 's1', anchorType: 'bar', points: ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0, source: 'manual' })) });
const full = { id: 'p1', scores: [{ id: 's1', sha256: 'a'.repeat(64), format: 'gp5', path: 'scores/t.gp5' }], recordings: [{ id: 'r1', sources: [{ type: 'youtube', videoId: 'abc123abc12' }], sync: { s1: data([0, 1000]) } }], warnings: [] };

test('a slim summary keeps which maps exist and drops their points; slimming twice changes nothing', () => {
    const slim = slimSummary(full);
    assert.deepEqual(slim.recordings[0].sync.s1, { stub: 1, anchorType: 'bar', count: 2, hash: syncKey(data([0, 1000])) });
    assert.deepEqual(slimSummary(slim), slim);
    assert.equal(full.recordings[0].sync.s1.points.length, 2, 'the input is left alone');
    assert.equal(checkSyncData(slim.recordings[0].sync.s1), null);
    assert.notEqual(syncKey(data([0, 1000])), syncKey(data([0, 1200])));
});

test('the earlier index.packs is removed when the index is written, and a merge does not bring it back', () => {
    const doc = { ...newSongJson(), index: { packs: { 'a.mpak': { size: 1, summary: full } } } };
    putSongIndex(doc, { packs: [{ file: 'a.mpak', size: 1, summary: slimSummary(full) }] });
    assert.equal(doc.index.packs, undefined);
    assert.ok(isSyncStub(doc.index.packSummaries['a.mpak'].summary.recordings[0].sync.s1));
    assert.ok(!serializeSongJson(doc).includes('"points"'));
    const theirs = { ...newSongJson(), index: { packs: { 'a.mpak': { size: 1, summary: full } } } };
    assert.equal(mergeSongJson(theirs, doc, theirs).index.packs, undefined);
    const gone = { ...newSongJson(), index: { packs: {} } };
    putSongIndex(gone);
    assert.equal(gone.index, undefined);
});

const u8 = (s) => new TextEncoder().encode(s);

test('a view built from stubs gets its points back from the pack', async () => {
    const score = u8('score'), sync = u8(JSON.stringify(data([0, 1000])));
    const manifest = {
        format: 'mpak', version: 1, id: '11111111-1111-4111-8111-111111111111', song: { title: 'T', artist: 'A' },
        scores: [{ id: 's1', sha256: await sha256(score), size: score.length, format: 'gp5', path: 'scores/t.gp5' }],
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }], sync: { s1: 'sync/a.json' } }],
    };
    manifest.files = { 'scores/t.gp5': { size: score.length, sha256: await sha256(score) }, 'sync/a.json': { size: sync.length, sha256: await sha256(sync) } };
    const bytes = await concatParts((await buildMpak(manifest, new Map([['scores/t.gp5', score], ['sync/a.json', sync]]))).parts);
    const summary = await packSummaryOfBytes(new Uint8Array(bytes.arrayBuffer ? await bytes.arrayBuffer() : bytes));
    assert.equal(summary.recordings[0].sync.s1.points.length, 2);

    const store = createMemoryStore();
    await store.open({ create: true });
    await store.write('A/B/T/a.mpak', new Uint8Array(bytes.arrayBuffer ? await bytes.arrayBuffer() : bytes));
    const size = (await store.stat('A/B/T/a.mpak')).size;
    const view = buildSongView({ path: 'A/B/T', files: [{ rel: 'a.mpak', size }], parts: { mpak: ['a.mpak'], scores: [], audio: [], sync: [], tabFolders: [], stemGroups: [], other: [], textTabs: [] }, songJson: null, packs: [{ rel: 'a.mpak', summary: slimSummary(summary) }], syncData: {}, tabSyncData: {}, stemsData: {}, scoreHashes: {}, kind: 'song' });
    const entry = view.recordings[0].syncs[0];
    assert.equal(entry.points, 2);
    assert.ok(isSyncStub(entry.data));

    const copy = await viewWithSyncs(store, view);
    assert.equal(copy.recordings[0].syncs[0].data.points[1].timeMs, 1000);
    assert.ok(isSyncStub(view.recordings[0].syncs[0].data), 'the export copy does not change the view');

    const known = new Map();
    await readViewSyncs(store, view, known);
    applySyncs(view, known);
    assert.equal(view.recordings[0].syncs[0].data.points[1].timeMs, 1000);
});
