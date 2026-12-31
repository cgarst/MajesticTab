import test from 'node:test';
import assert from 'node:assert/strict';
import { createRigHealth } from '../src/rig/health.js';

function watch() {
    let at = 0;
    const lines = [];
    const health = createRigHealth({ log: (line) => lines.push(line), now: () => at });
    const see = (ms, captured, played = captured) => { at += ms; return health.check({ captured, played, errors: 0, missing: 0, peak: 0.1, events: [], session: '' }); };
    return { health, see, lines };
}

test('a rig whose counts rise is left alone, however often it is asked', () => {
    const { see } = watch();
    assert.equal(see(0, 1), 'ok');
    assert.equal(see(5, 1), 'ok');
    for (let n = 2; n < 20; n++) assert.equal(see(1000, n), 'ok');
});

test('audio that stops on either side restarts the rig, three times and no more', () => {
    const { see, lines } = watch();
    for (let n = 0; n < 3; n++) {
        see(1000, 5, 5);
        assert.equal(see(1000, 5, 6), 'ok');
        assert.equal(see(1000, 5, 7), 'restart');
    }
    see(1000, 5);
    assert.equal(see(2000, 6, 5), 'give-up');
    assert.ok(lines.some((l) => l.includes('nothing captured for')));
});

test('a good run forgives earlier restarts, and time away is not a stall', () => {
    const { health, see } = watch();
    for (let round = 0; round < 6; round++) {
        see(1000, 1);
        assert.equal(see(2000, 1), 'restart');
        for (let n = 0; n <= 12; n++) see(1000, 100 + n);
    }
    health.pause();
    assert.equal(see(60000, 112), 'ok');
});
