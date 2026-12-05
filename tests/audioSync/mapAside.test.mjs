import test from 'node:test';
import assert from 'node:assert/strict';

const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } }; };
Object.defineProperty(globalThis, 'localStorage', { value: store(), configurable: true, writable: true });
const { saveRecord, loadRecord, loadStoredRecord, asideRecord, setMapAside, useSavedMap, loadRestorePoint, listRecords } = await import('../../src/audioSync/syncStore.js');

const media = { kind: 'youtube', videoId: 'abc123' };
const points = [{ id: 'a', barIndex: 0, timeMs: 0, source: 'auto' }, { id: 'b', barIndex: 1, timeMs: 2000, source: 'auto' }];
const other = [{ id: 'c', barIndex: 0, timeMs: 500, source: 'tap' }];
const KEY = 'open~song.gp~1 Song';

test('a map set aside is kept, unfollowed, and comes back', () => {
    const s = store();
    saveRecord(KEY, media, points, s);
    setMapAside(KEY, media, s);
    assert.equal(loadRecord(KEY, media, s), null);
    assert.equal(asideRecord(KEY, media, s).points.length, 2);
    assert.equal(loadStoredRecord(KEY, media, s).points.length, 2);
    assert.equal(listRecords(KEY, s).length, 1, 'export still has it');
    useSavedMap(KEY, media, s);
    assert.equal(loadRecord(KEY, media, s).points.length, 2);
});

test('saving points ends it, and a map replaced while aside becomes the restore point', () => {
    const s = store();
    saveRecord(KEY, media, points, s);
    setMapAside(KEY, media, s);
    saveRecord(KEY, media, other, s);
    assert.equal(loadRecord(KEY, media, s).points.length, 1);
    assert.equal(loadRestorePoint(KEY, media, s).points.length, 2);
    saveRecord(KEY, media, points, s);
    assert.equal(loadRecord(KEY, media, s).points.length, 2, 'the same points mapped again are used');
});

test('an existing restore point is left alone', () => {
    const s = store();
    saveRecord(KEY, media, points, s, 1, 'bar', { restoreTo: other });
    setMapAside(KEY, media, s);
    assert.equal(loadRestorePoint(KEY, media, s).points.length, 1);
});
