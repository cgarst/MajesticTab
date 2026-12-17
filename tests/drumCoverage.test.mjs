// Run with: node --test tests/drumCoverage.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { playedBeats } from '../src/audioSync/scorePositions.js';
import { clicksWithoutDrums, drumHitTicks, scoreHasDrums } from '../src/metronome/drumCoverage.js';

const BAR = 3840;
const bars = (n, num = 4, den = 4) => Array.from({ length: n }, (_, i) => ({ barIndex: i, start: i * num * (3840 / den), end: (i + 1) * num * (3840 / den), num, den }));
const beats = (n, num, den) => playedBeats(bars(n, num, den));
const every = (from, to, step) => { const t = []; for (let x = from; x < to; x += step) t.push(x); return t; };
/** One string per bar: x clicks, . is silent */
const draw = (mask, num = 4) => mask.map((c) => (c ? 'x' : '.')).join('').match(new RegExp(`.{${num}}`, 'g')).join(' ');
const run = (n, hits) => draw(clicksWithoutDrums(beats(n), hits));

test('no drums: every beat clicks', () => assert.equal(run(2, []), 'xxxx xxxx'));
test('a steady beat silences the click', () => assert.equal(run(2, every(0, 2 * BAR, 480)), '.... ....'));
test('a drumless intro and outro click, up to the beat the drums enter', () => {
    assert.equal(run(4, every(BAR + 1920, 3 * BAR, 480)), 'xxxx xx.. .... xxxx');
});
test('half time (a hit every two beats) stays silent', () => assert.equal(run(2, every(0, 2 * BAR, 1920)), '.... ....'));
test('a stop shorter than a bar stays silent', () => {
    assert.equal(run(3, [...every(0, BAR + 960, 480), ...every(2 * BAR, 3 * BAR, 480)]), '.... .... ....');
});
test('a stop of exactly a bar clicks, wherever it starts', () => {
    assert.equal(run(3, [...every(0, 1920, 480), ...every(BAR + 1920, 3 * BAR, 480)]), '..xx xx.. ....');
});
test('a lone crash in a drumless stretch does not stop the click', () => assert.equal(run(3, [BAR]), 'xxxx xxxx xxxx'));
test('a closing hit right after the groove belongs to it', () => {
    assert.equal(run(2, [...every(0, BAR, 480), BAR]), '.... ....');
});
test('a hit pushed just ahead of the beat counts for it', () => {
    assert.equal(run(2, every(0, 2 * BAR, 960).map((t) => Math.max(0, t - 20))), '.... ....');
});
test('6/8 with hits on the two dotted quarters stays silent', () => {
    assert.equal(draw(clicksWithoutDrums(beats(2, 6, 8), every(0, 2 * 2880, 1440)), 6), '...... ......');
});
test('stabs after a drumless stretch keep the click until a bar repeats', () => {
    const at = (bar, ...beat) => beat.map((b) => bar * BAR + b * 480 * 2);
    const hits = [...at(1, 0, 3.5), ...at(2, 0.5, 1, 1.5), ...at(3, 0, 3.5), ...at(4, 0, 3.5)];
    assert.equal(run(5, hits), 'xxxx xxxx xxxx .... ....');
});
test('drum hits follow the played bars, and ties and rests are not hits', () => {
    const beat = (playbackStart, ...notes) => ({ playbackStart, notes });
    const score = { tracks: [{ staves: [{ bars: [{ voices: [{ beats: [beat(0, {}), beat(960), beat(1920, { isTieDestination: true })] }] }] }] }] };
    const repeated = [{ barIndex: 0, start: 0 }, { barIndex: 0, start: BAR }];
    assert.deepEqual(drumHitTicks(score, repeated, [0]), [0, BAR]);
});

// scoreHasDrums: a drum track with a struck note
const scoreWith = (isPercussion, notes) => ({ tracks: [{ isPercussion, staves: [{ bars: [{ voices: [{ beats: [{ notes }] }] }] }] }] });
assert.equal(scoreHasDrums(scoreWith(true, [{}])), true);
assert.equal(scoreHasDrums(scoreWith(true, [])), false);
assert.equal(scoreHasDrums(scoreWith(false, [{}])), false);
assert.equal(scoreHasDrums(null), false);
