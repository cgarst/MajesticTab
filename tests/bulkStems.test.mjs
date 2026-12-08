// Bulk stem generation: which recordings are offered, and the one-at-a-time run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unsplitRecording, createStemRun } from '../src/bulkStems/stemQueue.js';

const file = (id, role = 'original') => ({ id, role, sources: [{ type: 'file', path: `${id}.m4a` }] });

test('a full band audio file of a song without stems is offered, the chosen one first', () => {
    assert.equal(unsplitRecording({ recordings: [file('a'), file('b')] }).id, 'a');
    assert.equal(unsplitRecording({ recordings: [file('a'), file('b')], selected: { original: 'b' } }).id, 'b');
});

test('nothing is offered without such a file, or once the song has stems', () => {
    assert.equal(unsplitRecording({ recordings: [] }), null);
    assert.equal(unsplitRecording({ recordings: [file('a', 'backing'), { id: 'y', role: 'original', sources: [{ type: 'youtube', videoId: 'x' }] }] }), null);
    assert.equal(unsplitRecording({ recordings: [file('a')], missing: [{ recording: 'a' }] }), null);
    assert.equal(unsplitRecording({ recordings: [file('a'), { id: 's', role: 'stem', stemGroup: {}, sources: [] }] }), null);
    assert.equal(unsplitRecording({ recordings: [{ ...file('a'), stems: [{}] }] }), null);
});

test('songs are split one after another, and a failure does not end the run', async () => {
    const order = [];
    const run = createStemRun({ splitOne: async (song) => { order.push(song.id); if (song.id === 'b') throw new Error('unreadable'); } });
    await run.add([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    assert.deepEqual(order, ['a', 'b', 'c']);
    assert.equal(run.count('done'), 2);
    assert.equal(run.items.get('b').message, 'unreadable');
    assert.equal(run.running, false);
});

test('stop cancels the song being split and drops the rest', async () => {
    const order = [];
    const run = createStemRun({
        splitOne: (song, { signal }) => new Promise((resolve, reject) => { order.push(song.id); signal.addEventListener('abort', () => reject(new Error('cancelled'))); }),
    });
    const done = run.add([{ id: 'a' }, { id: 'b' }]);
    run.stop();
    await done;
    assert.deepEqual(order, ['a']);
    assert.equal(run.items.size, 0);
});

test('a model that cannot be downloaded ends the run', async () => {
    const order = [];
    const run = createStemRun({ splitOne: async (song, { onProgress }) => { order.push(song.id); onProgress('model', 10); throw new Error('no network'); } });
    await run.add([{ id: 'a' }, { id: 'b' }]);
    assert.deepEqual(order, ['a']);
    assert.equal(run.error, 'no network');
});
