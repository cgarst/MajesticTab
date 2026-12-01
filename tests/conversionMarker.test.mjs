// Run with: node --test tests/conversionMarker.test.mjs
// The cloud hand-over, step 1: the converting device leaves `_library/conversion.json` in the cloud after its first complete tree sync (once,
// create-only, never replaced); tree sync never carries it; another device downloads the converted library and is never offered an undo of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { runTreeSync, syncSkipReason, emptyBaseline } from '../src/storage/treeSync.js';
import { CONVERSION_MARKER_PATH, readConversionMarker, writeConversionMarker, markAfterTreeSync } from '../src/storage/conversionMarker.js';
import { MANIFEST_KEY, conversionStatus, runDownload, undoConversion, undoPlan } from '../src/storage/libraryConversion.js';
import { treeBaselineKey } from '../src/storage/treeSync.js';

const u8 = (s) => new TextEncoder().encode(s);
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const kvOf = (m) => { const map = new Map(m ? [[MANIFEST_KEY, m]] : []); return { get: async (k) => map.get(k) ?? null, put: async (k, v) => map.set(k, v), delete: async (k) => map.delete(k) }; };
const SONG = '{"format":"majestictab_song","version":1,"tabs":{}}';

test('the marker: absent reads null; written once, create-only; never replaced; junk reads null', async () => {
    const r = await mem();
    assert.equal(await readConversionMarker(r), null);
    assert.equal(await writeConversionMarker(r, { at: 100, device: 'Mac', songs: 3 }), 'written');
    assert.deepEqual(await readConversionMarker(r), { at: 100, device: 'Mac', songs: 3, sourceAt: null, rule: null, oldCloud: null }, 'a marker without a source time');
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
    assert.deepEqual(await readConversionMarker(remote), { at: 50, device: 'Mac', songs: 2, sourceAt: 45, rule: { packRule: 'signals', ambiguous: 'loose' }, oldCloud: null }, 'the source time is when the old library was read');
    assert.equal((await conversionStatus(kv)).markers.loc, 60);
    assert.equal(await markAfterTreeSync({ kv, remote, location: 'loc', report, songs: 2, device: 'Mac' }), null, 'once per location');
    const other = await mem();
    await writeConversionMarker(other, { at: 1, device: 'Phone', songs: 1 });
    assert.equal(await markAfterTreeSync({ kv, remote: other, location: 'loc2', report, songs: 2, device: 'Mac' }), 'exists', 'another device was first there: kept');
});

test('runDownload: the converted library comes down; done; a stop continues; a device that converted here is refused', async () => {
    const remote = await mem();
    for (const p of ['A/X/One/song.json', 'A/X/Two/song.json']) await remote.write(p, u8(SONG), { ifVersion: null });
    await remote.write('A/X/One/one.gp', u8('gp'), { ifVersion: null });
    await writeConversionMarker(remote, { at: 10, device: 'Mac', songs: 2 });
    const local = await mem(), kv = kvOf(null);
    let baseline = emptyBaseline();
    const syncTree = ({ shouldStop, onProgress }) => runTreeSync({ local, remote, baseline, confirmed: true, shouldStop, onProgress }).then((o) => { if (o.status === 'done') baseline = o.baseline; return o; });
    // stopped after the first file
    let n = 0;
    const first = await runDownload({ kv, store: local, syncTree, marker: { at: 10, device: 'Mac', songs: 2 }, location: 'loc', shouldStop: () => n++ >= 1 });
    assert.deepEqual([first.ok, first.state, first.stopped], [false, 'stopped', true]);
    assert.equal((await conversionStatus(kv)).source, 'download');
    // continued
    const again = await runDownload({ kv, store: local, syncTree, location: 'loc' });
    assert.deepEqual([again.ok, again.state], [true, 'done']);
    assert.deepEqual((await local.list('')).map((e) => e.path).sort(), ['A/X/One/one.gp', 'A/X/One/song.json', 'A/X/Two/song.json'], 'the marker itself stays in the cloud');
    const m = await conversionStatus(kv);
    assert.deepEqual([m.state, m.source, m.marker.device], ['done', 'download', 'Mac']);
    assert.deepEqual(m.planned, ['A/X/One/one.gp', 'A/X/One/song.json', 'A/X/Two/song.json'], 'what the download brought, for its undo');
    assert.deepEqual([m.counts.received, m.counts.listed], [3, 0], 'the continued run adds to what the stopped one brought down');
    assert.equal((await runDownload({ kv, store: local, syncTree })).already, true);
    assert.equal((await runDownload({ kv: kvOf({ state: 'done', source: 'live' }), store: local, syncTree })).reason, 'converted-here');
    assert.equal((await runDownload({ kv: kvOf(null), store: local, syncTree, isSyncRunning: () => true })).reason, 'sync-running');
});

test('wiring: the download screens are their own module; the conversion screen only hands over to them', async () => {
    const fs = await import('node:fs');
    const src = (p) => fs.readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
    const dl = src('conversionDownloadUi.js');
    assert.match(dl, /S\.core\.runDownload\(\{/);
    assert.match(dl, /auto: false, confirmed: true, shouldStop, onProgress/);
    assert.doesNotMatch(dl, /H\.button\('Undo'|H\.undo/, 'a downloaded library offers no undo');
    const ui = src('conversionUi.js');
    assert.match(ui, /if \(prompt\?\.download\) return \(await download\(\)\)\.viewDownload\(S, H, prompt\.download\);/);
    assert.match(src('folderLibrary.js'), /if \(!out\.stopped\) \{\n\s*try \{\n\s*await markAfterTreeSync\(/);
    assert.match(src('conversionPrompt.js'), /await showConversionPrompt\(lib, state\)/);
});

test('Undo of a download is local only: the baseline is forgotten first, the cloud keeps every file and the next sync brings them back; added and changed files follow the conversion undo rules', async () => {
    const remote = await mem();
    const files = { 'A/X/One/song.json': SONG, 'A/X/One/one.gp': 'gp1', 'A/X/Two/song.json': SONG, 'A/X/Two/two.gp': 'gp2', '_library/setlists/s1.json': '{"id":"s1","name":"Set","items":[]}' };
    for (const [p, t] of Object.entries(files)) await remote.write(p, u8(t), { ifVersion: null });
    await writeConversionMarker(remote, { at: 10, device: 'Mac', songs: 2 });
    const local = await mem(), kv = kvOf(null), location = 'drive|lib';
    // the same baseline table folderLibrary.syncTree uses: the manifest's kv, under treeBaselineKey(location)
    const syncTree = async ({ shouldStop, onProgress } = {}) => {
        const baseline = (await kv.get(treeBaselineKey(location))) || emptyBaseline();
        const out = await runTreeSync({ local, remote, baseline, confirmed: true, shouldStop, onProgress });
        if (out.status === 'done') await kv.put(treeBaselineKey(location), out.baseline);
        return out;
    };
    assert.equal((await runDownload({ kv, store: local, syncTree, marker: { at: 10, device: 'Mac', songs: 2 }, location })).ok, true);
    assert.ok(Object.keys((await kv.get(treeBaselineKey(location))).files).length > 0, 'the download left a baseline');
    // after the download: the person adds a file, and changes one downloaded file
    await local.write('A/X/One/notes.txt', u8('mine'), { ifVersion: null });
    const two = await local.stat('A/X/Two/two.gp');
    await local.write('A/X/Two/two.gp', u8('gp2 changed here'), { ifVersion: two.version });
    const plan = await undoPlan({ store: local, kv });
    assert.deepEqual(plan.changed, ['A/X/Two/two.gp']);
    assert.deepEqual(plan.addedSince, ['A/X/One/notes.txt']);
    const undo = await undoConversion({ store: local, kv });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    assert.deepEqual((await local.list('')).map((e) => e.path).sort(), ['A/X/One/notes.txt', 'A/X/Two/two.gp'], 'the added file and the changed file stay');
    assert.deepEqual(await kv.get(treeBaselineKey(location)), emptyBaseline(), 'the baseline of that location is forgotten');
    assert.equal(await conversionStatus(kv), null, 'back to the startup prompt state');
    const cloudBefore = (await remote.list('')).map((e) => e.path).sort();
    // the next sync to the same location: nothing is removed from the cloud, the library comes back
    const next = await syncTree();
    assert.equal(next.status, 'done');
    assert.equal(next.plan.items.some((i) => i.action === 'delete-remote'), false, 'no deletion reaches the cloud');
    assert.deepEqual((await remote.list('')).map((e) => e.path).filter((p) => !p.includes('(conflict')).sort(), [...cloudBefore, 'A/X/One/notes.txt'].sort(), 'the cloud keeps every file (and receives the added one)');
    assert.equal(new TextDecoder().decode(await remote.read('A/X/One/one.gp')), 'gp1');
    const back = (await local.list('')).map((e) => e.path);
    for (const p of Object.keys(files)) assert.ok(back.includes(p), `${p} is back on the device`);
    // with the removal and a full undo: the box ticked removes the changed file too, and still nothing leaves the cloud
    const local2 = await mem(), kv2 = kvOf(null);
    const sync2 = async () => { const b = (await kv2.get(treeBaselineKey(location))) || emptyBaseline(); const o = await runTreeSync({ local: local2, remote, baseline: b, confirmed: true }); if (o.status === 'done') await kv2.put(treeBaselineKey(location), o.baseline); return o; };
    await runDownload({ kv: kv2, store: local2, syncTree: sync2, location });
    const t = await local2.stat('A/X/One/one.gp');
    await local2.write('A/X/One/one.gp', u8('changed'), { ifVersion: t.version });
    assert.equal((await undoConversion({ store: local2, kv: kv2, removeChanged: true })).ok, true);
    assert.equal((await local2.list('')).length, 0);
    const n2 = await sync2();
    assert.equal(n2.plan.items.some((i) => i.action === 'delete-remote'), false);
    assert.equal(new TextDecoder().decode(await remote.read('A/X/One/one.gp')), 'gp1', 'the cloud copy is untouched');
});

test('an undo of a download with no location is refused (it could not forget the baseline)', async () => {
    const local = await mem();
    await local.write('A/B/C/song.json', u8(SONG), { ifVersion: null });
    const kv = kvOf({ state: 'done', source: 'download', location: '', preexisting: [], planned: ['A/B/C/song.json'], sealed: null });
    assert.equal((await undoConversion({ store: local, kv })).reason, 'no-location');
    assert.equal((await local.list('')).length, 1);
});

test('the marker names the device in words for the other devices\' prompt, never the internal id', async () => {
    const { deviceLabel } = await import('../src/folderLibrary.js');
    assert.equal(deviceLabel({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit Edg/158' }), 'a web browser on Mac');
    assert.equal(deviceLabel({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), 'an iPhone');
    assert.equal(deviceLabel({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 }), 'an iPad');
    assert.equal(deviceLabel({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), 'a web browser on Windows');
    assert.equal(deviceLabel({}), 'another device');
    const fs = await import('node:fs');
    assert.match(fs.readFileSync(new URL('../src/folderLibrary.js', import.meta.url), 'utf8'), /device: deviceLabel\(\),/);
});
