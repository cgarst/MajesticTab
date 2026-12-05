// Run with: node --test tests/audioSync/cursorPath.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCursorPath, tautPath } from '../../src/audioSync/cursorPath.js';

// Even notes, 40 px a step, with a wider gap at each barline and times that wander by a few ms
const knots = [];
for (let i = 0, x = 0; i < 64; i++) { knots.push({ t: i * 167 + [0, 8, -6, 3][i % 4], x }); x += i % 16 === 15 ? 62 : 40; }

const speeds = (path) => {
    const out = [];
    for (let t = 400; t < knots.at(-1).t - 400; t += 16) out.push((path(t + 16) - path(t)) / 16);
    return out;
};
const spread = (v) => Math.max(...v) - Math.min(...v);

test('notes stay within the cursor and the speed varies far less than going note to note', () => {
    const path = createCursorPath(knots);
    for (const k of knots) assert.ok(Math.abs(path(k.t) - k.x) <= 11, `off by ${path(k.t) - k.x}`);
    const exact = createCursorPath(knots, { tolerance: 0, easeMs: 0 });
    assert.ok(spread(speeds(path)) < spread(speeds(exact)) / 3, `${spread(speeds(path))} ${spread(speeds(exact))}`);
    assert.ok(speeds(path).every((v) => v > 0));
});

test('a steady line is left alone, ends are met, and a real change of pace is followed without a step', () => {
    const even = createCursorPath([0, 1, 2, 3, 4].map((i) => ({ t: i * 500, x: i * 50 })));
    assert.ok(Math.abs(even(750) - 75) < 1e-6);
    assert.equal(Math.round(even(-100)), 0);
    assert.equal(Math.round(even(9000)), 200);
    const turn = createCursorPath([{ t: 0, x: 0 }, { t: 1000, x: 300 }, { t: 2000, x: 350 }]);
    let before = (turn(516) - turn(500)) / 16;
    for (let t = 516; t < 1500; t += 16) {
        const v = (turn(t + 16) - turn(t)) / 16;
        assert.ok(Math.abs(v - before) < 0.03, `step at ${t}`);
        before = v;
    }
});

test('the taut path bends only where the allowance forces it; degenerate lines do not fail', () => {
    assert.equal(tautPath([0, 1, 2, 3].map((i) => ({ t: i, x: i * 10 + (i % 2) })), 2).length, 2);
    assert.equal(createCursorPath([])(5), 0);
    assert.equal(createCursorPath([{ t: 1, x: 7 }, { t: 1, x: 9 }])(5), 7);
});
