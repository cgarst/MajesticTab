// Run with: node --test tests/audioSync/jamBridge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const events = [];
global.window = { dispatchEvent: (e) => events.push(e.type) };
global.CustomEvent = class { constructor(type) { this.type = type; } };
const { setJamHosting, isJamHosting, JAM_BRIDGE_EVENT } = await import('../../src/audioSync/jamBridge.js');

test('hosting is remembered and announced once per change', () => {
    assert.equal(isJamHosting(), false);
    setJamHosting(true);
    setJamHosting(true);
    assert.equal(isJamHosting(), true);
    setJamHosting(false);
    assert.equal(isJamHosting(), false);
    assert.deepEqual(events, [JAM_BRIDGE_EVENT, JAM_BRIDGE_EVENT]);
});
