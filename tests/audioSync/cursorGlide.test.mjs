// Run with: node --test tests/audioSync/cursorGlide.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCursorGlide } from '../../src/audioSync/cursorGlide.js';

// Two rows. Row 1 holds bars 0 and 1, row 2 holds bar 2. Each bar is 1920 ticks. The drawn beats are not the
// ones the tick lookup knows (a hidden track has beats the staff does not draw), so the map only needs the bars.
const row1 = { id: 'row1' };
const row2 = { id: 'row2' };
const bounds = (system, barX, barW, beats) => {
    const masterBarBounds = { staffSystemBounds: system, visualBounds: { x: barX, w: barW } };
    return beats.map(([rel, x]) => ({ beat: { playbackStart: rel }, onNotesX: x, barBounds: { masterBarBounds } }));
};
const staffSystems = [
    { bars: [
        { index: 0, bars: [{ beats: bounds(row1, 0, 200, [[0, 20], [960, 120]]) }] },
        { index: 1, bars: [{ beats: bounds(row1, 200, 200, [[0, 220]]) }] }
    ] },
    { bars: [{ index: 2, bars: [{ beats: bounds(row2, 0, 200, [[0, 20]]) }] }] }
];
const map = { bars: [0, 1, 2].map((barIndex, i) => ({ barIndex, occurrence: 0, startTick: i * 1920, endTick: (i + 1) * 1920 })) };

function make() {
    const calls = [];
    const handler = {
        placeBeatCursorNow: (c, b, x) => calls.push(['place', b.onNotesX, x]),
        moveCursorX: (x) => calls.push(['move', x])
    };
    let rendered = null;
    const api = { renderer: { boundsLookup: { staffSystems } }, customCursorHandler: handler, renderFinished: { on(f) { rendered = f; }, off() {} } };
    return { glide: createCursorGlide(api, map), calls, rerender: () => rendered() };
}

test('locate finds the drawn beat at a tick and the one after it', () => {
    const { glide } = make();
    const a = glide.locate(500);                       // before the second drawn beat of bar 0
    assert.equal(a.fromTick, 0);
    assert.equal(a.next.tick, 960);
    const b = glide.locate(1200);                      // after it: the next beat is the first of bar 1
    assert.equal(b.fromTick, 960);
    assert.equal(b.next.tick, 1920);
    const c = glide.locate(1920 + 500);                // bar 1 has one drawn beat: the next is the first of bar 2
    assert.equal(c.fromTick, 1920);
    assert.equal(c.next.tick, 3840);
    assert.equal(glide.locate(3840 + 100).next, null); // the last bar played has no next
});

test('a tick on or before a bar start picks its first beat; an unknown bar gives nothing', () => {
    const { glide } = make();
    assert.equal(glide.locate(0).fromTick, 0);
    assert.equal(createCursorGlide({ renderer: { boundsLookup: { staffSystems: [] } } }, map).locate(100), null);
});

test('the cursor is placed on reaching a beat, then only moved until the next one or a new rendering', () => {
    const { glide, calls, rerender } = make();
    const at = (tick) => glide.draw(glide.locate(tick), tick, (t) => t);
    assert.equal(at(240), true);
    assert.equal(calls[0][0], 'place');
    assert.equal(calls[1][0], 'move');
    calls.length = 0;
    assert.equal(at(600), false);
    assert.equal(calls.length, 1);
    assert.equal(at(1000), true);
    rerender();
    assert.equal(at(1000), true);
});

test('one path runs the whole line, over the barline and on to the end of its last bar', () => {
    const { glide, calls } = make();
    const x = (tick) => { glide.draw(glide.locate(tick), tick, (t) => t); return calls.at(-1)[1]; };
    assert.ok(Math.abs(x(0) - 20) < 2);
    assert.ok(Math.abs(x(1920) - 220) <= 10);          // the second bar's note, within the cursor's width
    assert.ok(x(3839) > 390);                          // bar 2 is on another line: this one ends at 400
    assert.ok(Math.abs(x(3840) - 20) < 2);             // and the next starts at its own first note
    let last = 0;
    for (let t = 0; t < 3840; t += 40) { const v = x(t); assert.ok(v >= last, `back at ${t}`); last = v; }
});

test('nothing happens without a handler', () => {
    assert.equal(createCursorGlide({ renderer: { boundsLookup: { staffSystems } } }, map).draw({ from: {}, next: null }, 0, (t) => t), false);
});
