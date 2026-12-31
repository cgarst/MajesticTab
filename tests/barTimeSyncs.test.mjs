import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveBarTimeSyncs, resolveCachedBarTimeSync } from '../src/storage/barTimeSyncs.js';

test('resolveCachedBarTimeSync places bar-times after a refreshed view replaces resolved syncs', async () => {
    const scoreSha = 'a'.repeat(64);
    const barTimes = { version: 1, recording: 'guitar-1', score: 'main', anchorType: 'bar', points: [2.5, 5.0] };
    const view = {
        scores: [{ sha256: scoreSha, format: 'gp5' }],
        recordings: [{ id: 'guitar-1', syncs: [{ score: scoreSha, anchorType: 'bar', points: 2, data: barTimes }] }],
    };
    const played = [{ barIndex: 0, occurrence: 0 }, { barIndex: 1, occurrence: 0 }];

    await resolveBarTimeSyncs(view, async () => new Uint8Array([1, 2, 3]), { readPlayedBars: async () => played });
    assert.deepEqual(view.recordings[0].syncs[0].data.points, [
        { timeMs: 2500, bar: 0, occurrence: 0, pos: 0 },
        { timeMs: 5000, bar: 1, occurrence: 0, pos: 0 },
    ]);

    // Simulate background lib.refresh() replacing view with unplaced bar-times again
    const placed = resolveCachedBarTimeSync(scoreSha, 'gp5', barTimes);
    assert.deepEqual(placed.points, [
        { timeMs: 2500, bar: 0, occurrence: 0, pos: 0 },
        { timeMs: 5000, bar: 1, occurrence: 0, pos: 0 },
    ]);
});
