// Run with: node --test tests/syncReport.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { writeStoreInfo } from '../src/storage/storeInfo.js';
import { applyPackSync } from '../src/storage/packSync.js';
import { fakeLocal, memoryBaselines } from './storage/fakeLocal.mjs';
import {
    buildSyncReport, entryFromItem, countEntries, groupBySong, describeEntry, summarizeCounts, quietLine, reportHasChanges,
    addToHistory, loadHistory, recordReport, REPORT_HISTORY_KEY, REPORT_HISTORY_MAX, REPORT_STORED_ENTRIES_MAX,
} from '../src/syncReport.js';

const LOC = 'test|store';
const newStore = async () => { const s = createMemoryStore(); await s.open({ create: true }); await writeStoreInfo(s); return s; };
const sync = async (store, local, baselines) => buildSyncReport(await applyPackSync({ store, local, baselines, location: LOC }), { at: 1 });
const byName = (report) => Object.fromEntries(report.entries.map((e) => [e.name, e]));

test('the report names each song that was sent, received, merged or removed, and which side changed', async () => {
    const store = await newStore();
    const a = fakeLocal(), baseA = memoryBaselines(), b = fakeLocal(), baseB = memoryBaselines();
    a.addSong('one', 'One'); a.addSong('two', 'Two'); a.addSong('three', 'Three');
    const first = await sync(store, a, baseA);
    assert.equal(first.counts.sent, 3);
    assert.deepEqual(first.entries.map((e) => [e.change, e.direction]), [['added', 'toCloud'], ['added', 'toCloud'], ['added', 'toCloud']]);

    const recv = await sync(store, b, baseB);
    assert.equal(recv.counts.received, 3);
    assert.ok(recv.entries.every((e) => e.change === 'added' && e.direction === 'toDevice'));

    // An edit on A is sent; a removal on B reaches A as a removal; a different edit on both sides is merged
    a.editSong('one', (s) => s.scores.set('b.gp5', 'second tab'));
    a.editSong('two', (s) => s.scores.set('c.gp5', 'x'));
    b.editSong('two', (s) => s.scores.set('d.gp5', 'y'));
    b.removeSong('three');
    const sentReport = await sync(store, a, baseA);
    assert.equal(byName(sentReport).One.change, 'changed');
    assert.equal(byName(sentReport).One.direction, 'toCloud');

    const bReport = await sync(store, b, baseB);
    const two = byName(bReport).Two;
    assert.equal(two.change, 'conflict');
    assert.equal(two.action, 'merge');
    assert.equal(bReport.counts.merged, 1);
    assert.equal(byName(bReport).One.direction, 'toDevice');
    assert.deepEqual([byName(bReport).Three.change, byName(bReport).Three.direction], ['removed', 'toCloud']);
    assert.equal(bReport.entries.length, 3);
    assert.match(describeEntry(two, 'the cloud'), /Changed on both sides/);
    assert.match(quietLine(bReport), /^Synced: /);
});

test('a removal is listed with the side it removed from', async () => {
    const store = await newStore();
    const a = fakeLocal(), baseA = memoryBaselines(), b = fakeLocal(), baseB = memoryBaselines();
    a.addSong('one', 'One'); a.addSong('two', 'Two');
    await sync(store, a, baseA); await sync(store, b, baseB);
    a.removeSong('one');
    const probe = await sync(store, a, baseA);
    const r = byName(probe).One;
    {
        assert.equal(r.change, 'removed');
        assert.equal(r.direction, 'toCloud');
        assert.equal(probe.counts.removedThere, 1);
        const back = await sync(store, b, baseB);
        assert.equal(byName(back).One.direction, 'toDevice');
        assert.equal(back.counts.removedHere, 1);
    }
});

test('entryFromItem maps every action, and a failure keeps its reason', () => {
    const base = { key: 'p:x', kind: 'pack', id: 'x', name: 'X', size: 5, ok: true };
    const e = (o) => entryFromItem({ ...base, ...o });
    assert.deepEqual([e({ action: 'upload', isNew: true }).change, e({ action: 'upload' }).change], ['added', 'changed']);
    assert.equal(e({ action: 'download' }).direction, 'toDevice');
    assert.equal(e({ action: 'merge' }).change, 'merged');
    assert.deepEqual([e({ action: 'delete-local' }).direction, e({ action: 'delete-remote' }).direction], ['toDevice', 'toCloud']);
    const f = e({ action: 'upload', ok: false, reason: 'quota' });
    assert.deepEqual([f.change, f.reason, f.direction], ['failed', 'quota', 'toCloud']);
    assert.match(describeEntry(f), /quota.*tried again next time/);
    assert.match(e({ action: 'upload', conflict: true }).reason, /removed in the cloud/);
});

test('files fetched for offline use are counted apart from what changed in the cloud', () => {
    const entries = [
        { change: 'added', action: 'download', direction: 'toDevice', how: 'offline' },
        { change: 'added', action: 'download', direction: 'toDevice', how: 'listed' },
        { change: 'added', action: 'download', direction: 'toDevice' },
    ];
    assert.deepEqual([countEntries(entries).offline, countEntries(entries).listed, countEntries(entries).received], [1, 1, 1]);
    const onlyOffline = { entries: entries.slice(0, 2), counts: countEntries(entries.slice(0, 2)), records: {} };
    assert.equal(reportHasChanges(onlyOffline), false);
    assert.equal(quietLine(onlyOffline), null);
});

test('grouping, counts line and the quiet line', () => {
    const report = buildSyncReport({ items: [
        { key: 'p:b', name: 'Beta', kind: 'pack', action: 'upload', ok: true, isNew: true },
        { key: 'p:a', name: 'Alpha', kind: 'pack', action: 'download', ok: true },
        { key: 'p:c', name: 'Gamma', kind: 'pack', action: 'delete-local', ok: true },
    ], records: { pulled: 1 } });
    assert.deepEqual(groupBySong(report).map((g) => g.name), ['Alpha', 'Beta', 'Gamma']);
    assert.equal(summarizeCounts(report.counts, 'Drive'), '1 received, 1 sent, 1 removed from this device');
    assert.equal(quietLine(buildSyncReport({ items: [], records: { pulled: 2 } })), 'Synced: library and settings updated');
    assert.equal(quietLine(buildSyncReport({ items: [], records: {} })), null);
});

test('history keeps the last 20, newest first, caps stored entries, and lives under a key backups do not carry', async () => {
    let list = [];
    for (let i = 0; i < 25; i++) list = addToHistory(list, { at: i, entries: [], counts: {}, records: {} });
    assert.equal(list.length, REPORT_HISTORY_MAX);
    assert.equal(list[0].at, 24);
    const big = { at: 1, entries: Array.from({ length: REPORT_STORED_ENTRIES_MAX + 5 }, (_, i) => ({ key: `p:${i}` })), counts: { sent: 305 }, records: {} };
    const stored = addToHistory([], big)[0];
    assert.equal(stored.entries.length, REPORT_STORED_ENTRIES_MAX);
    assert.equal(stored.entriesOmitted, 5);
    assert.equal(stored.counts.sent, 305);

    const mem = new Map();
    const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
    recordReport(storage, big); recordReport(storage, { ...big, at: 2 });
    assert.deepEqual(loadHistory(storage).map((r) => r.at), [2, 1]);
    mem.set(REPORT_HISTORY_KEY, '{not json');
    assert.deepEqual(loadHistory(storage), []);
    const { readFileSync } = await import('node:fs');
    assert.ok(!readFileSync(new URL('../src/backupRestore.js', import.meta.url), 'utf8').includes(REPORT_HISTORY_KEY));
});

test('hybrid: a pack only listed here is reported as listed, not as a cloud change', async () => {
    // exercised through the plan fields: outcome.how is set by applyPackSync for remote-only packs
    const e = entryFromItem({ key: 'p:x', kind: 'pack', name: 'X', action: 'download', ok: true, how: 'listed' });
    assert.equal(describeEntry(e), 'Added to the library, files stay in the cloud');
});

test('the report view escapes names, lists failures with their reason, and caps long lists', async () => {
    const { reportBodyHtml, historyHtml } = await import('../src/syncReportView.js');
    const esc = (v) => String(v).replace(/</g, '&lt;');
    const report = buildSyncReport({ items: [
        { key: 'p:a', name: '<b>A</b>', artist: 'Band', kind: 'pack', action: 'upload', ok: true, isNew: true, size: 2048 },
        { key: 'p:b', name: 'B', kind: 'pack', action: 'download', ok: false, reason: 'offline' },
    ] });
    const v = reportBodyHtml(report, { where: 'Drive', escape: esc, formatBytes: (n) => `${n / 1024} KB` });
    assert.match(v.head, /1 sent, 1 could not be synced/);
    assert.match(v.list, /&lt;b>A&lt;\/b> · Band/);
    assert.match(v.list, /Sent to Drive · 2 KB/);
    assert.match(v.list, /offline\)\. Will be tried again next time/);
    const many = buildSyncReport({ items: Array.from({ length: 250 }, (_, i) => ({ key: `p:${i}`, name: `S${i}`, kind: 'pack', action: 'upload', ok: true })) });
    assert.match(reportBodyHtml(many, { escape: esc }).list, /50 more not listed/);
    assert.match(historyHtml([report], { escape: esc }), /data-sync-action="open-report:0"/);
    assert.match(historyHtml([], {}), /No syncs recorded/);
});
