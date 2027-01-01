// The pack index in song.json holds stubs of sync maps; the points come back from the pack.
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from './helpers/memoryStore.js';
import { buildMpak, concatParts } from '../src/mpak/pack.js';
import { sha256 } from '../src/utils/sha256.js';
import { packSummaryOfBytes, readViewSyncs, applySyncs, isSyncStub } from '../src/storage/packSyncs.js';
import { putSongIndex, newSongJson, formatOps } from '../src/storage/songJson.js';
import { libraryRule } from '../src/storage/libraryRules.js';
import { mergeView, cliNativeRead } from './storage/nativeReadHarness.mjs';

const { serialize: serializeSongJson, merge: mergeSongJson } = formatOps('song');
const slimSummary = (summary) => libraryRule('slimSummary', { summary });
const syncKey = async (map) => (await libraryRule('syncKeys', { data: [map] }))[0];

const data = (ms) => ({ version: 1, recording: 'r1', score: 's1', anchorType: 'bar', points: ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0, source: 'manual' })) });
const full = { id: 'p1', scores: [{ id: 's1', sha256: 'a'.repeat(64), format: 'gp5', path: 'scores/t.gp5' }], recordings: [{ id: 'r1', sources: [{ type: 'youtube', videoId: 'abc123abc12' }], sync: { s1: data([0, 1000]) } }], warnings: [] };

test('a slim summary keeps which maps exist and drops their points; slimming twice changes nothing', async () => {
    const slim = (await slimSummary(full));
    assert.deepEqual(slim.recordings[0].sync.s1, { stub: 1, anchorType: 'bar', count: 2, hash: (await syncKey(data([0, 1000]))) });
    assert.deepEqual((await slimSummary(slim)), slim);
    assert.equal(full.recordings[0].sync.s1.points.length, 2, 'the input is left alone');
    assert.notEqual((await syncKey(data([0, 1000]))), (await syncKey(data([0, 1200]))));
});

test('the earlier index.packs is removed when the index is written, and a merge does not bring it back', async () => {
    const doc = { ...newSongJson(), index: { packs: { 'a.mpak': { size: 1, summary: full } } } };
    putSongIndex(doc, { packs: [{ file: 'a.mpak', size: 1, summary: (await slimSummary(full)) }] });
    assert.equal(doc.index.packs, undefined);
    assert.ok(isSyncStub(doc.index.packSummaries['a.mpak'].summary.recordings[0].sync.s1));
    assert.ok(!(await serializeSongJson(doc)).includes('"points"'));
    const theirs = { ...newSongJson(), index: { packs: { 'a.mpak': { size: 1, summary: full } } } };
    assert.equal((await mergeSongJson(theirs, doc, theirs)).index.packs, undefined);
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
    const view = mergeView({ path: 'A/B/T', files: [{ rel: 'a.mpak', size }], parts: { mpak: ['a.mpak'], scores: [], audio: [], sync: [], other: [] }, packs: [{ rel: 'a.mpak', summary: (await slimSummary(summary)) }] });
    const entry = view.recordings[0].syncs[0];
    assert.equal(entry.points, 2);
    assert.ok(isSyncStub(entry.data));

    // what the read asks the page to write into song.json's index has the stubs, never the points
    const upkeep = [];
    await cliNativeRead(() => store)(null, null, {}, (e) => { if (e.type === 'song') upkeep.push(e.upkeep); });
    assert.deepEqual(upkeep[0].packs[0].summary, await slimSummary(summary));

    const known = new Map();
    await readViewSyncs(store, view, known);
    applySyncs(view, known);
    assert.equal(view.recordings[0].syncs[0].data.points[1].timeMs, 1000);
});

test('the points of a pack are read without reading its scores', async () => {
    const score = new Uint8Array(300000);
    for (let at = 0; at < score.length; at += 65536) crypto.getRandomValues(score.subarray(at, at + 65536));   // bytes that do not compress
    const sync = u8(JSON.stringify(data([0, 1000])));
    const manifest = {
        format: 'mpak', version: 1, id: '11111111-1111-4111-8111-111111111111', song: { title: 'T', artist: 'A' },
        scores: [{ id: 's1', sha256: await sha256(score), size: score.length, format: 'pdf', path: 'scores/t.pdf' }],
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }], sync: { s1: 'sync/a.json' } }],
    };
    const bytes = await concatParts((await buildMpak(manifest, new Map([['scores/t.pdf', score], ['sync/a.json', sync]]))).parts);
    let largest = 0;
    const store = { stat: async () => ({ size: bytes.length, version: '1' }), read: async (path, { range }) => { largest = Math.max(largest, range.end - range.start); return bytes.slice(range.start, range.end); } };
    const hash = await syncKey(data([0, 1000]));
    const view = { path: 'A/B/T', recordings: [{ syncs: [{ data: { stub: 1, hash }, origins: [{ kind: 'pack', pack: 'a.mpak' }] }] }] };
    const known = new Map();
    await readViewSyncs(store, view, known);
    assert.deepEqual(known.get(hash).points, data([0, 1000]).points);
    assert.ok(largest < score.length, `a read of ${largest} bytes took the score`);
});
