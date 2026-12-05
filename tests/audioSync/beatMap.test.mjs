// Run with: node --test tests/audioSync/beatMap.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBeatMap } from '../../src/audioSync/beatMap.js';

test('every note start is listed, also under a note held from the start of the bar', () => {
    const held = { id: 'held' };
    const slice = (start, nextBeat = null) => ({ start, highlightedBeats: [{ beat: held }], nextBeat });
    const lookup = { masterBars: [{ masterBar: { index: 0 }, start: 3840, end: 7680, firstBeat: slice(0, slice(960, slice(1920))) }] };
    const map = buildBeatMap(lookup);
    assert.deepEqual(map.ticks, [3840, 4800, 5760]);
    assert.equal(map.entries.length, 1);
});
