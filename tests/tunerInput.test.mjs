// Run: node tests/tunerInput.test.mjs
import assert from 'node:assert/strict';
import { matchInput } from '../src/tuner/input.js';

const input = (deviceId, label) => ({ kind: 'audioinput', deviceId, label });
const devices = [
    input('default', 'Default - Scarlett 2i2 USB (1235:8210)'),
    input('built', 'MacBook Pro Microphone'),
    input('usb', 'Scarlett 2i2 USB (1235:8210)'),
    { kind: 'audiooutput', deviceId: 'out', label: 'Scarlett 2i2 USB' },
];
assert.equal(matchInput(devices, 'Scarlett 2i2 USB').deviceId, 'usb');
assert.equal(matchInput(devices, 'Scarlett 2i2').deviceId, 'usb');
assert.equal(matchInput(devices, 'Quad Cortex'), undefined);
assert.equal(matchInput([input('x', '')], 'Scarlett'), undefined, 'no names before permission');
console.log('tunerInput ok');
