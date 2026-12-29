// Run: node tests/tunerPitch.test.mjs
import assert from 'node:assert/strict';
import { detectPitch, createPitchTracker, pickTarget } from '../src/tuner/pitch.js';
import { pluckSamples, PLUCK_SECONDS, PLUCKS } from '../src/tuner/pluck.js';

const SR = 48000;
let seed = 1;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function tone(freq, { amp = 0.2, partials = [1, 0.5, 0.3, 0.2], noise = 0, size = 4096 } = {}) {
    return Float32Array.from({ length: size }, (_, i) =>
        amp * partials.reduce((v, a, k) => v + a * Math.sin(2 * Math.PI * freq * (k + 1) * i / SR + k), 0) + noise * (rnd() * 2 - 1));
}
const cents = (a, b) => 1200 * Math.log2(a / b);

// B0 to E5, with a weak fundamental and a strong third harmonic as a phone microphone hears them
for (const freq of [30.87, 41.2, 82.41, 110, 196, 329.63, 659.26]) {
    for (const partials of [undefined, [0.25, 1, 0.6, 0.3], [0.3, 0.4, 1, 0.2]]) {
        const got = detectPitch(tone(freq, { partials }), SR);
        assert.ok(Math.abs(cents(got.freq, freq)) < 3, `${freq} Hz read as ${got.freq}`);
    }
}
assert.ok(Math.abs(cents(detectPitch(tone(82.41, { amp: 0.006 }), SR).freq, 82.41)) < 3, 'a very quiet string');
assert.ok(Math.abs(cents(detectPitch(tone(110, { amp: 0.1, noise: 0.03 }), SR).freq, 110)) < 8, 'in a noisy room');
assert.equal(detectPitch(new Float32Array(4096), SR).freq, -1, 'silence');
assert.equal(detectPitch(tone(0, { amp: 0, noise: 0.1 }), SR).freq, -1, 'noise alone');

const tracker = createPitchTracker();
assert.equal(tracker.push(null, 0), null);
assert.equal(tracker.push(40, 10), 40);
tracker.push(40.02, 20);
assert.ok(Math.abs(tracker.push(52, 30) - 40.01) < 1e-9, 'a lone octave jump is ignored');
tracker.push(40.01, 40);
tracker.push(45, 50);
assert.ok(Math.abs(tracker.push(45.02, 60) - 45.01) < 1e-9, 'a repeated new note takes over');
assert.ok(tracker.push(null, 1000) !== null, 'held while the sound fades');
assert.equal(tracker.push(null, 3000), null, 'then dropped');

const E_STANDARD = [40, 45, 50, 55, 59, 64];
assert.deepEqual(pickTarget(38.9, E_STANDARD), { note: 40, cents: -110, stringIndex: 0 }, 'a flat low E still reads as E');
assert.deepEqual(pickTarget(42.6, E_STANDARD), { note: 43, cents: -40, stringIndex: -1 }, 'between strings, the nearest note');
assert.deepEqual(pickTarget(60.55, [], 60), { note: 60, cents: 55, stringIndex: -1 }, 'the shown note holds near the boundary');
assert.equal(pickTarget(60.65, [], 60).note, 61);

// The reference sound: two plucks at exactly the asked pitch
for (const freq of [41.2, 82.41, 329.63]) {
    const samples = pluckSamples(freq, SR);
    assert.equal(samples.length, Math.round(PLUCK_SECONDS * SR) * PLUCKS);
    for (const start of [0.1, PLUCK_SECONDS + 0.1]) {
        const at = Math.round(start * SR);
        const got = detectPitch(samples.subarray(at, at + 4096), SR);
        assert.ok(Math.abs(cents(got.freq, freq)) < 3, `pluck of ${freq} Hz reads as ${got.freq}`);
    }
    assert.ok(samples.every(v => Math.abs(v) <= 0.5001), 'no clipping');
}

console.log('tunerPitch: ok');
