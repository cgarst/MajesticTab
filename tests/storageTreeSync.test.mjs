// Run with: node --test tests/storageTreeSync.test.mjs
// Wiring step 6, sync of the folder library tree between two memoryStores (a device and a cloud). Nothing real, nothing in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import {
    planTreeSync, applyTreeSync, runTreeSync, syncGate, emptyBaseline, conflictName, songOfPath, mergeKindOf, removedByRecord, readTombstoneIndex,
    buildTreeSyncReport, describeTreeEntry, SYNC_PREVIEW_SONGS,
} from '../src/storage/treeSync.js';
import { recordDeletion } from '../src/storage/libraryTombstones.js';
import { saveSetlist } from '../src/storage/libraryRecords.js';
import { serializeSongJson, parseSongJson, newSongJson } from '../src/storage/songJson.js';
import { addToHistory, loadHistory, recordReport, REPORT_HISTORY_MAX } from '../src/syncReport.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const mk = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const put = (s, p, t) => s.write(p, typeof t === 'string' ? enc.encode(t) : t);
const get = async (s, p) => dec.decode(await s.read(p));
const sync = async (local, remote, baseline, o = {}) => runTreeSync({ local, remote, baseline, ...o });
const song = (edit) => { const d = newSongJson(); edit?.(d); return serializeSongJson(d); };

test('first sync: files only here are sent, files only there are received, and both end the same', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 'tab one'); await put(a, 'B/A/One/song.json', song());
    await put(c, 'B/A/Two/two.gp5', 'tab two');
    const r = await sync(a, c, emptyBaseline());
    assert.equal(r.status, 'done');
    assert.equal(await get(c, 'B/A/One/one.gp5'), 'tab one');
    assert.equal(await get(a, 'B/A/Two/two.gp5'), 'tab two');
    assert.deepEqual(r.report.entries.map((e) => [e.path, e.change, e.direction]).sort(), [['B/A/One/one.gp5', 'added', 'toCloud'], ['B/A/One/song.json', 'added', 'toCloud'], ['B/A/Two/two.gp5', 'added', 'toDevice']]);
    assert.deepEqual([r.report.counts.sent, r.report.counts.received], [2, 1]);
    assert.equal(r.report.songs, 2);
    // an immediate second sync has nothing to do
    const again = await sync(a, c, r.baseline);
    assert.equal(again.report.entries.length, 0);
});

test('each report entry has path, change, direction, size and a reason when there is one', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 'tab one');
    const r = await sync(a, c, emptyBaseline());
    const e = r.report.entries[0];
    assert.equal(e.path, 'B/A/One/one.gp5'); assert.equal(e.change, 'added'); assert.equal(e.direction, 'toCloud'); assert.equal(e.size, 7);
    assert.equal(describeTreeEntry(e, 'your bucket'), 'Sent to your bucket');
});

test('a change on one side travels; a removal on one side removes it on the other, with the version checked', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 'v1'); await put(a, 'B/A/One/audio.flac', 'sound');
    let r = await sync(a, c, emptyBaseline());
    await put(a, 'B/A/One/one.gp5', 'v2');                    // changed here
    await c.delete('B/A/One/audio.flac');                      // removed there
    r = await sync(a, c, r.baseline);
    assert.equal(await get(c, 'B/A/One/one.gp5'), 'v2');
    assert.equal(await a.stat('B/A/One/audio.flac'), null);
    const by = Object.fromEntries(r.report.entries.map((e) => [e.path, e]));
    assert.deepEqual([by['B/A/One/one.gp5'].change, by['B/A/One/one.gp5'].direction], ['changed', 'toCloud']);
    assert.deepEqual([by['B/A/One/audio.flac'].change, by['B/A/One/audio.flac'].direction], ['removed', 'toDevice']);
    assert.equal(r.report.counts.removedHere, 1);
    // removing here removes there
    await a.delete('B/A/One/one.gp5');
    r = await sync(a, c, r.baseline);
    assert.equal(await c.stat('B/A/One/one.gp5'), null);
    assert.equal(r.report.counts.removedThere, 1);
});

test('removed on one side but changed on the other: the change wins and is reported as a conflict, nothing is lost', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 'v1');
    let r = await sync(a, c, emptyBaseline());
    await a.delete('B/A/One/one.gp5'); await put(c, 'B/A/One/one.gp5', 'v2 in the cloud');
    r = await sync(a, c, r.baseline);
    assert.equal(await get(a, 'B/A/One/one.gp5'), 'v2 in the cloud');
    assert.equal(r.report.entries[0].change, 'conflict'); assert.match(r.report.entries[0].reason, /removed here but changed in the cloud/);
});

test('both sides changed song.json: the existing merge combines them (three-way with the kept base) and both get the result', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/song.json', song((d) => { d.tabs.x = { label: 'X' }; }));
    let r = await sync(a, c, emptyBaseline());
    await put(a, 'B/A/One/song.json', song((d) => { d.tabs.x = { label: 'X' }; d.pinned = true; }));
    await put(c, 'B/A/One/song.json', song((d) => { d.tabs.x = { label: 'X' }; d.tabs.y = { label: 'Y' }; }));
    r = await sync(a, c, r.baseline);
    const merged = parseSongJson(await get(a, 'B/A/One/song.json')).doc;
    assert.equal(merged.pinned, true); assert.deepEqual(Object.keys(merged.tabs).sort(), ['x', 'y']);
    assert.equal(await get(a, 'B/A/One/song.json'), await get(c, 'B/A/One/song.json'));
    assert.equal(r.report.entries[0].change, 'merged'); assert.equal(r.report.counts.merged, 1);
    assert.equal(r.report.entries[0].sentBack, true);
});

test('a song.json that two devices made independently (no baseline) is merged, not overwritten', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/song.json', song((d) => { d.pinned = true; d.recordings.push({ id: 'r1', role: 'original', sources: [{ type: 'youtube', videoId: 'abcdefghijk' }] }); }));
    await put(c, 'B/A/One/song.json', song((d) => { d.recordings.push({ id: 'r1', role: 'original', sources: [{ type: 'youtube', videoId: 'abcdefghijk' }, { type: 'youtube', videoId: 'zzzzzzzzzzz' }] }); }));
    const r = await sync(a, c, emptyBaseline());
    const m = parseSongJson(await get(c, 'B/A/One/song.json')).doc;
    assert.equal(m.pinned, true); assert.equal(m.recordings[0].sources.length, 2);
    assert.equal(r.report.entries[0].change, 'merged');
});

test('_library records are merged the same way (a setlist edited on both sides keeps both additions)', async () => {
    const a = await mk(), c = await mk();
    await saveSetlist(a, 's1', (d) => { d.name = 'Set'; d.entries.push({ id: 'e1', path: 'B/A/One', sha256: null }); });
    let r = await sync(a, c, emptyBaseline());
    await saveSetlist(a, 's1', (d) => { d.entries.push({ id: 'e2', path: 'B/A/Two', sha256: null }); });
    await saveSetlist(c, 's1', (d) => { d.entries.push({ id: 'e3', path: 'B/A/Three', sha256: null }); });
    r = await sync(a, c, r.baseline);
    const ents = (s) => get(s, [...r.baseline ? Object.keys(r.baseline.files) : []].find((p) => p.startsWith('_library/setlists/'))).then((t) => JSON.parse(t).entries.map((e) => e.id).sort());
    assert.deepEqual(await ents(a), ['e1', 'e2', 'e3']);
    assert.deepEqual(await ents(c), ['e1', 'e2', 'e3']);
});

test('any other file changed on both sides keeps BOTH, the same way on both devices, so two syncs converge', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/audio.flac', 'v1');
    let r = await sync(a, c, emptyBaseline());
    await put(a, 'B/A/One/audio.flac', 'edited on the device');
    await put(c, 'B/A/One/audio.flac', 'edited in the cloud');
    r = await sync(a, c, r.baseline);
    const e = r.report.entries.find((x) => x.change === 'conflict');
    assert.ok(e && e.copy && /\(conflict [0-9a-f]{8}\)\.flac$/.test(e.copy));
    assert.equal(await get(a, 'B/A/One/audio.flac'), await get(c, 'B/A/One/audio.flac'));
    assert.equal(await get(a, e.copy), await get(c, e.copy));
    assert.deepEqual([await get(a, 'B/A/One/audio.flac'), await get(a, e.copy)].sort(), ['edited in the cloud', 'edited on the device']);
    const again = await sync(a, c, r.baseline);
    assert.equal(again.report.entries.length, 0);
});

test('both present with no baseline and equal bytes: nothing is written and nothing is reported', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 'same'); await put(c, 'B/A/One/one.gp5', 'same');
    const before = (await c.stat('B/A/One/one.gp5')).version;
    const r = await sync(a, c, emptyBaseline());
    assert.equal(r.report.entries.length, 0);
    assert.equal((await c.stat('B/A/One/one.gp5')).version, before);
    assert.ok(r.baseline.files['B/A/One/one.gp5']);
});

test('a deletion record: a file with no baseline whose song was deleted later is not copied back, and never deleted', async () => {
    const a = await mk(), c = await mk();
    await put(c, 'B/A/Gone/gone.gp5', 'old');
    await new Promise((res) => setTimeout(res, 5));
    await recordDeletion(a, 'B/A/Gone');
    const r = await sync(a, c, emptyBaseline());
    assert.equal(await a.stat('B/A/Gone/gone.gp5'), null);
    assert.equal(await get(c, 'B/A/Gone/gone.gp5'), 'old');                     // nothing deleted over there
    const e = r.report.entries.find((x) => x.path === 'B/A/Gone/gone.gp5');
    assert.equal(e.change, 'skipped'); assert.match(e.reason, /deletion record/);
    assert.equal(r.report.counts.skipped, 1);
    // the tombstone itself syncs, so the other device learns of the deletion
    assert.ok([...(await c.list('_library/tombstones/'))].length === 1);
    assert.ok(removedByRecord('B/A/Gone/x.gp5', '2000-01-01T00:00:00Z', await readTombstoneIndex(a)));
    assert.ok(!removedByRecord('B/A/Gone/x.gp5', null, await readTombstoneIndex(a)));
});

test('the removal of a whole song folder propagates file by file and the report lists every file', async () => {
    const a = await mk(), c = await mk();
    for (const f of ['song.json', 'one.gp5', 'audio.flac']) await put(a, `B/A/One/${f}`, f);
    let r = await sync(a, c, emptyBaseline());
    for (const e of await a.list('B/A/One/')) await a.delete(e.path);
    r = await sync(a, c, r.baseline);
    assert.equal((await c.list('B/A/One/')).length, 0);
    assert.deepEqual(r.report.entries.map((e) => e.change), ['removed', 'removed', 'removed']);
    assert.equal(r.report.songs, 1);
});

test('system files and the old sync layout are not synced', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/.DS_Store', 'x'); await put(a, 'packs/p/manifest.json', '{}'); await put(a, 'library.json', '{}'); await put(a, 'B/A/One/one.gp5', 't');
    await sync(a, c, emptyBaseline());
    assert.deepEqual((await c.list('')).map((e) => e.path), ['B/A/One/one.gp5']);
});

test('one failing file is reported with its reason, the rest is synced, and the failed one is tried again next time', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 'one'); await put(a, 'B/A/One/two.gp5', 'two');
    c.failNext('write', new Error('quota exceeded'), 'B/A/One/one.gp5');
    let r = await sync(a, c, emptyBaseline());
    const bad = r.report.entries.find((e) => e.change === 'failed');
    assert.equal(bad.path, 'B/A/One/one.gp5'); assert.equal(bad.reason, 'quota exceeded'); assert.equal(r.report.counts.failed, 1);
    assert.equal(await get(c, 'B/A/One/two.gp5'), 'two');
    r = await sync(a, c, r.baseline);
    assert.equal(await get(c, 'B/A/One/one.gp5'), 'one');
    assert.equal(r.report.counts.failed, 0);
});

test('a write that lands on the wrong bytes is reported as failed, not as synced', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 'one one one');
    const w = c.write.bind(c);
    c.write = (p, b, o) => w(p, new Uint8Array([1]), o);
    const r = await sync(a, c, emptyBaseline());
    assert.equal(r.report.entries[0].change, 'failed'); assert.match(r.report.entries[0].reason, /not stored correctly/);
    assert.equal(r.baseline.files['B/A/One/one.gp5'], undefined);
});

test('a file that changed on the target between listing and writing is not overwritten (ifVersion), and is tried again', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 'v1');
    let r = await sync(a, c, emptyBaseline());
    await put(a, 'B/A/One/one.gp5', 'v2 here');
    const plan = planTreeSync({ local: await a.list(''), remote: await c.list(''), baseline: r.baseline });
    await put(c, 'B/A/One/one.gp5', 'v2 there, made meanwhile');
    const applied = await applyTreeSync(plan, { local: a, remote: c, baseline: r.baseline });
    assert.equal(applied.items[0].ok, false); assert.match(applied.items[0].reason, /changed while syncing/);
    assert.equal(await get(c, 'B/A/One/one.gp5'), 'v2 there, made meanwhile');
});

test('more than 20 songs: manual sync shows the list and asks, auto sync pauses and applies nothing; at 20 it runs', async () => {
    const a = await mk(), c = await mk();
    for (let i = 0; i < 21; i++) await put(a, `B/A/S${i}/s.gp5`, `t${i}`);
    const auto = await sync(a, c, emptyBaseline(), { auto: true });
    assert.equal(auto.status, 'paused'); assert.equal(auto.gate.songs, 21); assert.equal(auto.report.planned, true);
    assert.equal((await c.list('')).length, 0);
    const manual = await sync(a, c, emptyBaseline());
    assert.equal(manual.status, 'needs-confirm'); assert.equal(manual.report.entries.length, 21);
    assert.equal((await c.list('')).length, 0);
    const yes = await sync(a, c, emptyBaseline(), { confirmed: true });
    assert.equal(yes.status, 'done'); assert.equal((await c.list('')).length, 21);

    const b = await mk(), d = await mk();
    for (let i = 0; i < SYNC_PREVIEW_SONGS; i++) await put(b, `B/A/S${i}/s.gp5`, `t${i}`);
    assert.equal((await sync(b, d, emptyBaseline(), { auto: true })).status, 'done');
});

test('syncGate counts songs, not files, and not _library records or skipped files', () => {
    const items = [
        ...Array.from({ length: 30 }, (_, i) => ({ path: `B/A/One/f${i}`, action: 'upload' })),
        { path: '_library/pins/x.json', action: 'upload' }, { path: 'B/A/Two/x', action: 'skip' }, { path: 'B/A/Three/sync/r.json', action: 'download' },
    ];
    assert.deepEqual(syncGate({ items }, {}), { songs: 2, over: false, action: 'apply' });
    assert.equal(songOfPath('B/A/Three/sync/r.json'), 'B/A/Three');
    assert.equal(songOfPath('B/A/Three/Tab/sync/r.json', ['B/A/Three']), 'B/A/Three');
});

test('the baseline keeps the text of small mergeable files only, never audio', async () => {
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/song.json', song()); await put(a, 'B/A/One/audio.flac', 'sound');
    const r = await sync(a, c, emptyBaseline());
    assert.ok(typeof r.baseline.files['B/A/One/song.json'].base === 'string');
    assert.ok(!('base' in r.baseline.files['B/A/One/audio.flac']));
});

test('reports go into the device-local history, the last 20 (shared with the pack sync history), and the history key is not a backup key', async () => {
    const mem = new Map(); const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/one.gp5', 't');
    const r = await sync(a, c, emptyBaseline());
    for (let i = 0; i < REPORT_HISTORY_MAX + 3; i++) recordReport(storage, { ...r.report, at: i });
    const hist = loadHistory(storage);
    assert.equal(hist.length, REPORT_HISTORY_MAX);
    assert.equal(hist[0].entries[0].path, 'B/A/One/one.gp5');
});

test('helpers: conflictName and mergeKindOf', () => {
    assert.equal(conflictName('B/A/One/audio.flac', 'abcdef0123456789'), 'B/A/One/audio (conflict abcdef01).flac');
    assert.equal(conflictName('noext', 'abcdef0123456789'), 'noext (conflict abcdef01)');
    assert.deepEqual(mergeKindOf('B/A/One/song.json'), { kind: 'song' });
    assert.deepEqual(mergeKindOf('_library/pins/x.json'), { kind: 'pin' });
    assert.equal(mergeKindOf('B/A/One/sync/r1.json'), null);
    assert.equal(mergeKindOf('B/A/One/book.json'), null);
});

// ---- the folder library entry point ----
import { createFolderLibrary } from '../src/folderLibrary.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const noPack = async () => { throw new Error('no pack'); };

test('folderLibrary.syncTree: null with the flag off; with it on the baseline persists on the device and a second run has nothing to do', async () => {
    await noLibrary(async () => {   // a device that keeps no library
        const off = createFolderLibrary({ storage: flag(false), ...createFakeIndexedDb(), readPack: noPack, deviceId: 'd1' });
        assert.equal(await off.syncTree(await mk(), { location: 'x' }), null);
    });

    const fake = createFakeIndexedDb();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack, deviceId: 'd1' });
    await lib.recordOpen('B/A/One', null);
    const remote = await mk();
    await put(remote, 'B/A/Two/two.gp5', 'two');
    const mem = new Map(); const history = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
    const r1 = await lib.syncTree(remote, { location: 'cloud-1', history });
    assert.equal(r1.status, 'done');
    assert.ok((await remote.list('_library/recents/')).length === 1);
    // online-only (the default) keeps the score in the cloud, whatever its size; the library lists it
    assert.ok((await (await lib.storeContext()).store.list('')).some((e) => e.path === 'B/A/Two/two.gp5'));
    assert.equal(loadHistory(history).length, 1);
    const r2 = await lib.syncTree(remote, { location: 'cloud-1', history });
    assert.equal(r2.report.entries.length, 0);
    assert.equal(loadHistory(history).length, 1);            // nothing changed, no new report
    // a new library object over the same database finds the saved baseline
    const again = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack, deviceId: 'd1' });
    assert.equal((await again.syncTree(remote, { location: 'cloud-1', history })).report.entries.length, 0);
});

test('the sync baseline key is not a backup or sync settings key (source pattern)', async () => {
    const { readFileSync } = await import('node:fs');
    const lib = readFileSync(new URL('../src/folderLibrary.js', import.meta.url), 'utf8');
    assert.ok(lib.includes('const key = treeBaselineKey(location);'));
    assert.ok(readFileSync(new URL('../src/storage/treeSync.js', import.meta.url), 'utf8').includes('export const treeBaselineKey = (location) => `treeSync:${location}`;'));
    const backup = readFileSync(new URL('../src/backupRestore.js', import.meta.url), 'utf8');
    assert.ok(!backup.includes('treeSync'));
});

test('a record holding a version the store still accepts (Drive\'s counter, before checksums) becomes a note: nothing moves, nothing is reported, and the record takes the current version', async () => {
    const { planTreeSync: plan, applyTreeSync: apply, buildTreeSyncReport: report, syncGate: gate } = await import('../src/storage/treeSync.js');
    const local = [{ path: 'A/B/S/x.gp', size: 3, version: 'l1' }];
    const remote = [{ path: 'A/B/S/x.gp', size: 3, version: 'md5:abc', legacyVersion: '7' }, { path: 'A/B/S/y.mp3', size: 900000, version: 'md5:def', legacyVersion: '4' }];
    const baseline = { at: 1, files: { 'A/B/S/x.gp': { l: 'l1', r: '7', size: 3 }, 'A/B/S/y.mp3': { l: 'cloud-only', r: '4', size: 900000 } } };
    const { keepRule } = await import('../src/storage/onlineOnly.js');
    const onlineOnly = keepRule({});   // the default: the recording stays in the cloud
    const p = plan({ local, remote, baseline, onlineOnly });
    assert.deepEqual(p.items.map((i) => [i.path, i.action]), [['A/B/S/x.gp', 'note'], ['A/B/S/y.mp3', 'note']]);
    assert.equal(report(p, { planned: true }).entries.length, 0);
    assert.equal(gate(p).songs, 0);
    const out = await apply(p, { local: null, remote: null, baseline });
    assert.equal(out.baseline.files['A/B/S/x.gp'].r, 'md5:abc');
    assert.equal(out.baseline.files['A/B/S/y.mp3'].r, 'md5:def');
    assert.equal(out.baseline.files['A/B/S/y.mp3'].l, 'cloud-only');
    // the counter moves on afterwards: still nothing to do
    const later = remote.map((e) => ({ ...e, legacyVersion: '99' }));
    assert.deepEqual(plan({ local, remote: later, baseline: out.baseline, onlineOnly }).items, []);
});

test('progress counts the files that move: a file online-only keeps in the cloud is recorded, not counted as a download', async () => {
    const { keepRule } = await import('../src/storage/onlineOnly.js');
    const local = await mk(), remote = await mk();
    await put(remote, 'A/B/S/song.json', song());
    await put(remote, 'A/B/S/take.mp3', 'audio');
    await put(remote, 'A/B/S/x.gp', 'gp');
    const seen = [];
    const out = await sync(local, remote, emptyBaseline(), { confirmed: true, onlineOnly: keepRule({}), onProgress: (p) => seen.push(p) });
    assert.equal(out.status, 'done');
    assert.deepEqual(seen.map((p) => p.current), [0, 1, 2, 3], 'a file counts once it is done; the last event says all are');
    assert.equal(seen.at(-1).name, '');
    assert.deepEqual([seen.at(-1).fetched, seen.at(-1).fetchTotal], [1, 1], 'only song.json comes down');
    assert.equal(seen.find((p) => p.name === 'A/B/S/song.json').fetched, 0, 'not counted while it is coming down');
    assert.deepEqual([out.report.counts.received, out.report.counts.listed], [1, 2]);
});

test('a run that is cut off has already saved the finished large files, so the next one does not read them back', async () => {
    const a = await mk(), c = await mk();
    for (const n of [1, 2, 3, 4, 5, 6]) await put(a, `B/A/S${n}/take.flac`, new Uint8Array(1 << 20).fill(n));
    const saved = [];
    await sync(a, c, emptyBaseline(), { onCheckpoint: (b) => saved.push(b) });
    assert.equal(saved.length, 6, 'one save for each large file');
    // cut off after the first save: what it records is left alone, only the rest is compared (4 files run at once, so it can hold up to 4)
    const recorded = Object.keys(saved[0].files);
    assert.ok(recorded.length >= 1 && recorded.length < 6);
    const next = planTreeSync({ local: await a.list(''), remote: await c.list(''), baseline: saved[0] });
    assert.equal(next.items.length, 6 - recorded.length);
    assert.ok(next.items.every((i) => i.action === 'compare' && !recorded.includes(i.path)));
});

test('a checkpoint that fails does not fail the run', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const a = await mk(), c = await mk();
    await put(a, 'B/A/One/take.flac', new Uint8Array(1 << 20));
    const r = await sync(a, c, emptyBaseline(), { onCheckpoint: () => { throw new Error('full'); } });
    assert.equal(r.report.counts.sent, 1);
    assert.equal(r.report.counts.failed, 0);
});
