// Bulk audio mapping: which tabs are offered, and the one-at-a-time run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fullBandRecording, unmappedTabsForSong, createMapRun } from '../src/bulkMap/mapQueue.js';

const rec = (id, role = 'original', syncs = []) => ({
    id, role, sources: [{ type: 'file', path: `${id}.m4a` }], syncs,
});

const gp = (sha256) => ({ sha256, format: 'gp' });

test('fullBandRecording picks chosen or first local original, stemDefault, or stemGroup', () => {
    assert.equal(fullBandRecording({ recordings: [rec('a'), rec('b')] }).id, 'a');
    assert.equal(fullBandRecording({ recordings: [rec('a'), rec('b')], selected: { original: 'b' } }).id, 'b');
    assert.equal(fullBandRecording({
        recordings: [{ id: 'lead', role: 'stem', sources: [{ type: 'file', path: 'drums.m4a' }] }],
        stemDefault: { lead: 'lead', parts: [{ id: 'lead' }] },
    }).id, 'lead');
    assert.equal(fullBandRecording({
        recordings: [{ id: 'sg-1', role: 'original', stemGroup: { dir: 'stems', stems: [{ path: 'stems/bass.m4a' }] }, sources: [{ type: 'file', path: 'stems/bass.m4a' }] }],
    }).id, 'sg-1');
});

test('fullBandRecording returns null for books, missing files, backing, or YouTube only', () => {
    assert.equal(fullBandRecording({ kind: 'book', recordings: [rec('a')] }), null);
    assert.equal(fullBandRecording({ recordings: [rec('a', 'backing')] }), null);
    assert.equal(fullBandRecording({ recordings: [{ id: 'yt-1', role: 'original', sources: [{ type: 'youtube', videoId: 'x' }] }] }), null);
    assert.equal(fullBandRecording({ recordings: [rec('a')], missing: [{ recording: 'a' }] }), null);
});

test('unmappedTabsForSong lists unmapped gp tabs with defaultTab first and skips mapped or borrowed tabs', () => {
    const view = {
        defaultTab: 't2',
        scores: [gp('t1'), gp('t2'), { sha256: 'p1', format: 'pdf' }, { sha256: 'x1', format: 'txt' }, { format: 'gp' }],
        recordings: [rec('a')],
    };
    assert.deepEqual(unmappedTabsForSong(view).tabs.map((t) => t.sha256), ['t2', 't1']);

    // Once defaultTab has a bar mapping, t1 borrows it and is skipped too
    const borrowed = {
        ...view,
        recordings: [rec('a', 'original', [{ score: 't2', anchorType: 'bar', data: { points: [{ bar: 0, timeMs: 0 }] } }])],
    };
    assert.deepEqual(unmappedTabsForSong(borrowed).tabs, []);

    // If only t1 is mapped (not defaultTab), t2 is still unmapped
    const onlyOtherMapped = {
        ...view,
        recordings: [rec('a', 'original', [{ score: 't1', anchorType: 'bar', data: { points: [{ bar: 0, timeMs: 0 }] } }])],
    };
    assert.deepEqual(unmappedTabsForSong(onlyOtherMapped).tabs.map((t) => t.sha256), ['t2']);
});

test('tabs are mapped one after another, and a failure does not stop the run', async () => {
    const order = [];
    const run = createMapRun({
        mapOne: async (entry) => {
            order.push(entry.id);
            if (entry.id === 'b') throw new Error('no fit');
        },
    });
    await run.add([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    assert.deepEqual(order, ['a', 'b', 'c']);
    assert.equal(run.count('done'), 2);
    assert.equal(run.count('failed'), 1);
    assert.equal(run.items.get('b').message, 'no fit');
    assert.equal(run.running, false);
});

test('stop cancels the active tab and drops queued tabs', async () => {
    const order = [];
    const run = createMapRun({
        mapOne: (entry, { signal }) => new Promise((_resolve, reject) => {
            order.push(entry.id);
            signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
        }),
    });
    const done = run.add([{ id: 'a' }, { id: 'b' }]);
    run.stop();
    await done;
    assert.deepEqual(order, ['a']);
    assert.equal(run.items.size, 0);
});
