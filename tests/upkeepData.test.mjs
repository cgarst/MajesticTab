// What Needs attention lists from the folder library's own flags (src/folderLibraryHousekeeping.js upkeepData).
import test from 'node:test';
import assert from 'node:assert/strict';
import { upkeepData } from '../src/folderLibraryHousekeeping.js';

test('the folder-level name flag is not listed, other flags are', () => {
    const snap = { reconciled: { roots: [], unfiled: [], issues: [], state: { table: {} } }, views: new Map() };
    const attention = [
        { kind: 'flag', path: 'A/B/Song', code: 'name-problem', names: [{ name: 'Stems/x.m4a', problems: ['too-long'] }] },
        { kind: 'flag', path: 'A/B/Other', code: 'nested-folder' },
    ];
    const out = upkeepData(snap, { attention });
    assert.deepEqual(out.others.map((o) => o.code), ['nested-folder']);
    assert.equal(out.counts.total, 1);
});
