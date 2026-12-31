import test from 'node:test';
import assert from 'node:assert/strict';
import { readRigs, addRig, chooseRig, renameRig, removeRig } from '../src/rig/rigs.js';

const defaults = () => ({ presets: [{ name: 'Clean' }], active: 0 });

test('presets saved before rigs become the first rig', () => {
    const s = readRigs({ presets: [{ name: 'Clean', nam: 'a.nam' }], active: 0 }, defaults());
    assert.deepEqual(s.rigs.map((r) => r.name), ['My rig']);
    assert.equal(s.presets, s.rigs[0].presets);
    assert.equal(s.presets[0].nam, 'a.nam');
});

test('a copy is its own, names do not repeat, and the last rig stays', () => {
    const s = readRigs(null, defaults());
    addRig(s, 'My rig', s.presets);
    assert.equal(s.rigs[1].name, 'My rig 2');
    s.presets[0].nam = 'b.nam';
    chooseRig(s, 0);
    assert.equal(s.presets[0].nam, undefined);
    renameRig(s, '  Drop C ');
    renameRig(s, '   ');
    assert.equal(s.rigs[0].name, 'Drop C');
    removeRig(s);
    removeRig(s);
    assert.deepEqual(s.rigs.map((r) => r.name), ['My rig 2']);
    assert.equal(s.presets, s.rigs[0].presets);
});
