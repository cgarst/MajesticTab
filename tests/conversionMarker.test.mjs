// Run with: node --test tests/conversionMarker.test.mjs
// The cloud hand-over, step 1: the converting device leaves `_library/conversion.json` in the cloud after its first complete tree sync (once,
// create-only, never replaced); tree sync never carries it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { runTreeSync, syncSkipReason, emptyBaseline } from '../src/storage/treeSync.js';
import { CONVERSION_MARKER_PATH, readConversionMarker, writeConversionMarker, markAfterTreeSync } from '../src/storage/conversionMarker.js';
import { MANIFEST_KEY, conversionStatus } from '../src/storage/conversionRecord.js';

const u8 = (s) => new TextEncoder().encode(s);
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const kvOf = (m) => { const map = new Map(m ? [[MANIFEST_KEY, m]] : []); return { get: async (k) => map.get(k) ?? null, put: async (k, v) => map.set(k, v), delete: async (k) => map.delete(k) }; };
const SONG = '{"format":"majestictab_song","version":1,"tabs":{}}';

test('the marker: absent reads null; written once, create-only; never replaced; junk reads null', async () => {
    const r = await mem();
    assert.equal(await readConversionMarker(r), null);
    assert.equal(await writeConversionMarker(r, { at: 100, device: 'Mac', songs: 3 }), 'written');
    assert.deepEqual(await readConversionMarker(r), { at: 100, device: 'Mac', songs: 3, sourceAt: null, rule: null }, 'a marker without a source time');
    assert.equal(await writeConversionMarker(r, { at: 200, device: 'Phone', songs: 9 }), 'exists');
    assert.equal((await readConversionMarker(r)).device, 'Mac', 'the first one stays');
    const j = await mem();
    await j.write(CONVERSION_MARKER_PATH, u8('not json'), { ifVersion: null });
    assert.equal(await readConversionMarker(j), null);
});

test('tree sync never carries the marker, either way', async () => {
    assert.ok(syncSkipReason(CONVERSION_MARKER_PATH));
    const local = await mem(), remote = await mem();
    await writeConversionMarker(remote, { at: 1, device: 'Mac', songs: 1 });
    await local.write(CONVERSION_MARKER_PATH, u8('{"format":"majestictab_conversion","at":5}'), { ifVersion: null });
    await local.write('Band/Album/Song/song.json', u8(SONG), { ifVersion: null });
    const out = await runTreeSync({ local, remote, baseline: emptyBaseline(), confirmed: true });
    assert.equal(out.status, 'done');
    assert.equal(out.plan.items.some((i) => i.path === CONVERSION_MARKER_PATH), false);
    assert.equal((await readConversionMarker(remote)).at, 1, 'the cloud copy is untouched');
});

test('markAfterTreeSync: only a device that converted, after a complete sync, once per location', async () => {
    const remote = await mem();
    const report = { counts: { failed: 0 } };
    assert.equal(await markAfterTreeSync({ kv: kvOf(null), remote, location: 'loc', report, songs: 2, device: 'Mac' }), null, 'no conversion: nothing');
    assert.equal(await markAfterTreeSync({ kv: kvOf({ state: 'stopped' }), remote, location: 'loc', report, songs: 2, device: 'Mac' }), null);
    assert.equal(await markAfterTreeSync({ kv: kvOf({ state: 'done', source: 'download' }), remote, location: 'loc', report, songs: 2, device: 'Mac' }), null, 'a downloading device never writes it');
    const kv = kvOf({ state: 'done', source: 'live', finishedAt: 50, startedAt: 40, recordTime: new Date(45).toISOString(), rule: { packRule: 'signals', ambiguous: 'loose' } });
    assert.equal(await markAfterTreeSync({ kv, remote, location: 'loc', report: { counts: { failed: 1 } }, songs: 2, device: 'Mac' }), null, 'a sync with failures waits');
    assert.equal(await readConversionMarker(remote), null);
    assert.equal(await markAfterTreeSync({ kv, remote, location: 'loc', report, songs: 2, device: 'Mac', now: 60 }), 'written');
    assert.deepEqual(await readConversionMarker(remote), { at: 50, device: 'Mac', songs: 2, sourceAt: 45, rule: { packRule: 'signals', ambiguous: 'loose' } }, 'the source time is when the old library was read');
    assert.equal((await conversionStatus(kv)).markers.loc, 60);
    assert.equal(await markAfterTreeSync({ kv, remote, location: 'loc', report, songs: 2, device: 'Mac' }), null, 'once per location');
    const other = await mem();
    await writeConversionMarker(other, { at: 1, device: 'Phone', songs: 1 });
    assert.equal(await markAfterTreeSync({ kv, remote: other, location: 'loc2', report, songs: 2, device: 'Mac' }), 'exists', 'another device was first there: kept');
});

test('the marker names the device in words for the other devices\' prompt, never the internal id', async () => {
    const { deviceLabel } = await import('../src/folderLibrary.js');
    assert.equal(deviceLabel({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit Edg/158' }), 'a web browser on Mac');
    assert.equal(deviceLabel({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), 'an iPhone');
    assert.equal(deviceLabel({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 }), 'an iPad');
    assert.equal(deviceLabel({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), 'a web browser on Windows');
    assert.equal(deviceLabel({}), 'another device');
    const fs = await import('node:fs');
    assert.match(fs.readFileSync(new URL('../src/folderLibrary.js', import.meta.url), 'utf8'), /device: deviceLabel\(\) \}\)/);
});
