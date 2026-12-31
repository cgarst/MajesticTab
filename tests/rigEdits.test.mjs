import test from 'node:test';
import assert from 'node:assert/strict';
import { addRig, isEdited, readRigs, revertRig, saveRig, storedRig } from '../src/rig/rigs.js';

test('a turned knob is heard but kept only when saved', () => {
    const settings = readRigs(null, { presets: [{ name: 'Clean', gate_db: -60 }] });
    const rig = settings.rigs[0];
    settings.presets[0].gate_db = -45;
    assert.equal(isEdited(rig), true);
    assert.equal(storedRig(rig).presets[0].gate_db, -60);
    revertRig(rig);
    assert.equal(rig.presets[0].gate_db, -60);
    rig.presets[0].gate_db = -50;
    saveRig(rig);
    assert.equal(isEdited(rig), false);
    assert.equal(storedRig(rig).presets[0].gate_db, -50);
    addRig(settings, 'Copy', rig.presets);
    assert.equal(isEdited(settings.rigs[1]), false);
});
