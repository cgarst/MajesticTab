// Run with: node --test tests/audioSync/synthPath.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSynthPath } from '../../src/audioSync/synthPath.js';

// One bar of four quarters at 120 bpm (500 ms each), played twice, notes 100 px apart
const masterBar = { index: 0, timeSignatureNumerator: 4, timeSignatureDenominator: 4 };
const beats = [0, 1, 2, 3].map((i) => ({ playbackStart: i * 960, voice: { bar: { masterBar } } }));
const masterBarBounds = { staffSystemBounds: {}, visualBounds: { x: 0, w: 420 } };
const trackBeats = beats.map((beat, i) => ({ beat, onNotesX: 20 + i * 100, barBounds: { masterBarBounds } }));
const api = { score: { tempo: 120 }, renderer: { boundsLookup: { staffSystems: [{ bars: [{ index: 0, bars: [{ beats: trackBeats }] }] }] } } };
const lookup = { masterBars: [0, 3840].map((start) => ({ masterBar, start, end: start + 3840, tempoChanges: [] })) };
const near = (a, b) => assert.ok(Math.abs(a - b) < 4, `${a} is not near ${b}`);

test('between two beat calls the cursor travels the line, and stops soon after a call that never comes', () => {
    const synth = createSynthPath(api, lookup);
    assert.equal(synth.x(0), null);
    assert.equal(synth.beat(beats[1], { tick: 960, at: 1000, lastsMs: 500, rate: 1 }), true);
    near(synth.x(1000), 120);
    for (let t = 1016; t <= 1250; t += 16) synth.x(t);
    near(synth.x(1250), 170);
    let x = 0;
    for (let t = 1266; t < 2400; t += 16) x = synth.x(t);
    near(x, 230);                       // the beat's end and a short overrun
});

test('half speed, a repeated bar, a start inside a beat and a stop', () => {
    const synth = createSynthPath(api, lookup);
    synth.beat(beats[1], { tick: 4800, at: 0, lastsMs: 1000, rate: 0.5 });   // second pass
    near(synth.x(0), 120);
    for (let t = 16; t <= 496; t += 16) synth.x(t);
    near(synth.x(500), 170);
    synth.stop();
    assert.equal(synth.x(600), null);
    synth.beat(beats[2], { tick: 2400, at: 700, lastsMs: 250, rate: 1, resumeTick: 2400 });
    near(synth.x(700), 270);
    assert.equal(synth.beat({ playbackStart: 0, voice: { bar: { masterBar: { index: 7 } } } }, { tick: 0, at: 0, lastsMs: 1, rate: 1 }), false);
});
