// Run with: node --test tests/syncReport.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { addToHistory, loadHistory, recordReport, REPORT_HISTORY_KEY, REPORT_HISTORY_MAX, REPORT_STORED_ENTRIES_MAX } from '../src/syncReport.js';

test('history keeps the last 20, newest first, caps stored entries, and lives under a key backups do not carry', async () => {
    let list = [];
    for (let i = 0; i < 25; i++) list = addToHistory(list, { at: i, entries: [], counts: {}, records: {} });
    assert.equal(list.length, REPORT_HISTORY_MAX);
    assert.equal(list[0].at, 24);
    const big = { tree: true, at: 1, entries: Array.from({ length: REPORT_STORED_ENTRIES_MAX + 5 }, (_, i) => ({ key: `p:${i}` })), counts: { sent: 305 }, records: {} };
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
