// Run: node tests/storageUsage.test.mjs
// The storage diagram's arithmetic: summing sizes and bar segments drawn to one scale.
import assert from 'node:assert/strict';
import { sumSizes, totalOf, barSegments } from '../src/utils/storageUsageCore.js';

assert.equal(totalOf({ tabs: 5000, audio: 70000, fonts: 7000, classtab: 3000, cache: 0 }), 85000);
assert.equal(sumSizes([{ size: 3 }, { size: undefined }, null, { size: 4 }]), 7);

const segs = barSegments({ tabs: 50, audio: 0, fonts: 25, classtab: 0 }, 100);
assert.deepEqual(segs.map((s) => [s.id, s.index, s.percent]), [['tabs', 0, 50], ['fonts', 2, 25]]);
assert.deepEqual(barSegments({ tabs: 1 }, 0), []);
assert.equal(barSegments({ tabs: 1 }, 1e9)[0].percent, 0.5);

console.log('storageUsage: ok');
