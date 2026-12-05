// Run with: node --test tests/audioSync/smoothClock.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSmoothClock } from '../../src/audioSync/smoothClock.js';

test('a jittery clock is drawn at an even pace that stays with it', () => {
    const clock = createSmoothClock();
    let last = null;
    for (let i = 0; i <= 600; i++) {
        const t = i * 16;
        const out = clock.update(1000 + t + [0, 6, -5, 3, -4][i % 5], t);
        if (i > 30) assert.ok(Math.abs(out - last - 16) < 1, `step ${out - last}`);
        if (i > 30) assert.ok(Math.abs(out - 1000 - t) < 6);
        last = out;
    }
});

test('a seek, a hold and a reset take the audio clock at once, and the rate is followed', () => {
    const clock = createSmoothClock();
    clock.update(0, 0);
    assert.equal(clock.update(5000, 16), 5000);                    // seek forward
    assert.equal(clock.update(100, 32), 100);                      // seek back
    assert.equal(clock.update(100, 48, { hold: true }), 100);
    assert.equal(clock.update(108, 64, { rate: 0.5 }), 108);
    clock.reset();
    assert.equal(clock.update(90, 80), 90);
});

test('a small step back in the audio clock never moves the drawing back', () => {
    const clock = createSmoothClock();
    clock.update(1000, 0);
    assert.ok(clock.update(940, 16) >= 1000);
});
