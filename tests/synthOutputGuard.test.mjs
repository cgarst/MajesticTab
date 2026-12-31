import test from 'node:test';
import assert from 'node:assert/strict';
import { guardSynthOutput } from '../src/gpProcessor/synthOutputGuard.js';

/** An output shaped as AlphaTab's: the source starts when `load()` is called, as when the worklet arrives. */
function fakeOutput() {
    const sources = [], loads = [];
    const output = {
        source: null,
        play() {
            const source = { started: false, stopped: false,
                start() { assert.ok(!this.started, 'started twice'); this.started = true; },
                stop() { if (!this.started) throw new Error('cannot call stop without calling start first'); this.stopped = true; } };
            sources.push(source);
            this.source = source;
            loads.push(() => this.source.start(0));
        },
        pause() { this.source?.stop(); this.source = null; },
        destroy() { this.pause(); },
    };
    guardSynthOutput(output);
    return { output, sources, load: async () => { loads.splice(0).forEach((f) => f()); await null; } };
}

test('a pause before the output has started is made once it has', async () => {
    const { output, sources, load } = fakeOutput();
    output.play();
    output.pause();
    await load();
    assert.equal(sources[0].stopped, true);
    assert.equal(output.source, null);
});

test('a play before the output has started takes the pause back and starts nothing twice', async () => {
    const { output, sources, load } = fakeOutput();
    output.play();
    output.pause();
    output.play();
    await load();
    assert.equal(sources.length, 1);
    assert.equal(sources[0].stopped, false);
    assert.equal(output.source, sources[0]);
});

test('once started, pause and play act at once, and destroy before a start does not throw', async () => {
    const { output, sources, load } = fakeOutput();
    output.play();
    await load();
    output.pause();
    assert.equal(sources[0].stopped, true);
    output.play();
    output.destroy();
    assert.equal(output.source, null);
});
