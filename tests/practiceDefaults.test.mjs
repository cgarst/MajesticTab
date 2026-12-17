// Run: node tests/practiceDefaults.test.mjs
import assert from 'node:assert/strict';
import {
    normalizeMetronomeDefault,
    normalizeCountInMode,
    nextCountInMode,
    shouldCountInForBar,
    getDefaultMetronome,
    setDefaultMetronome,
    getDefaultCountIn,
    setDefaultCountIn,
    isMetronomeNonGlobal,
    metronomeDefaultFor,
    DEFAULT_METRONOME_KEY,
    DEFAULT_COUNT_IN_KEY
} from '../src/metronome/practiceDefaults.js';

// Mock localStorage
const store = new Map();
globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); }
};

assert.equal(normalizeMetronomeDefault('off'), 'off');
assert.equal(normalizeMetronomeDefault('on'), 'on');
assert.equal(normalizeMetronomeDefault('drums'), 'drums');
assert.equal(normalizeMetronomeDefault('invalid'), 'off');
assert.equal(normalizeMetronomeDefault(null), 'off');

assert.equal(normalizeCountInMode('off'), 'off');
assert.equal(normalizeCountInMode('on'), 'on');
assert.equal(normalizeCountInMode('beginning'), 'beginning');
assert.equal(normalizeCountInMode(true), 'on');
assert.equal(normalizeCountInMode(false), 'off');
assert.equal(normalizeCountInMode('bogus'), 'off');

assert.equal(nextCountInMode('off'), 'on');
assert.equal(nextCountInMode('on'), 'beginning');
assert.equal(nextCountInMode('beginning'), 'off');
assert.equal(nextCountInMode(null), 'on');

assert.equal(shouldCountInForBar('off', true), false);
assert.equal(shouldCountInForBar('off', false), false);
assert.equal(shouldCountInForBar('on', true), true);
assert.equal(shouldCountInForBar('on', false), true);
assert.equal(shouldCountInForBar('beginning', true), true);
assert.equal(shouldCountInForBar('beginning', false), false);

assert.equal(getDefaultMetronome(), 'off');
assert.equal(setDefaultMetronome('drums'), 'drums');
assert.equal(store.get(DEFAULT_METRONOME_KEY), 'drums');
assert.equal(getDefaultMetronome(), 'drums');
assert.equal(setDefaultMetronome('bad'), 'off');
assert.equal(getDefaultMetronome(), 'off');

assert.equal(getDefaultCountIn(), 'off');
assert.equal(setDefaultCountIn('beginning'), 'beginning');
assert.equal(store.get(DEFAULT_COUNT_IN_KEY), 'beginning');
assert.equal(getDefaultCountIn(), 'beginning');
assert.equal(setDefaultCountIn('bad'), 'off');
assert.equal(getDefaultCountIn(), 'off');

// isMetronomeNonGlobal: global 'off'
assert.equal(isMetronomeNonGlobal({ enabled: false, withoutDrums: false, hasDrums: true, defaultMetronome: 'off' }), false);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: false, hasDrums: true, defaultMetronome: 'off' }), true);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: true, hasDrums: true, defaultMetronome: 'off' }), true);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: true, hasDrums: false, defaultMetronome: 'off' }), true);

// isMetronomeNonGlobal: global 'on'
assert.equal(isMetronomeNonGlobal({ enabled: false, withoutDrums: false, hasDrums: true, defaultMetronome: 'on' }), true);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: false, hasDrums: true, defaultMetronome: 'on' }), false);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: true, hasDrums: true, defaultMetronome: 'on' }), true);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: true, hasDrums: false, defaultMetronome: 'on' }), false);

// isMetronomeNonGlobal: global 'drums' (falls back to 'off' when song has no drums)
assert.equal(isMetronomeNonGlobal({ enabled: false, withoutDrums: true, hasDrums: true, defaultMetronome: 'drums' }), true);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: false, hasDrums: true, defaultMetronome: 'drums' }), true);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: true, hasDrums: true, defaultMetronome: 'drums' }), false);
assert.equal(isMetronomeNonGlobal({ enabled: false, withoutDrums: true, hasDrums: false, defaultMetronome: 'drums' }), false);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: false, hasDrums: false, defaultMetronome: 'drums' }), true);
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: true, hasDrums: false, defaultMetronome: 'drums' }), true);

// metronomeDefaultFor: only "Without drums" depends on the song
assert.equal(metronomeDefaultFor(true, 'drums'), 'drums');
assert.equal(metronomeDefaultFor(false, 'drums'), 'off');
assert.equal(metronomeDefaultFor(false, 'on'), 'on');
assert.equal(metronomeDefaultFor(false, 'off'), 'off');

// isMetronomeNonGlobal: reads stored default when defaultMetronome is omitted
setDefaultMetronome('on');
assert.equal(isMetronomeNonGlobal({ enabled: true, withoutDrums: false, hasDrums: true }), false);
assert.equal(isMetronomeNonGlobal({ enabled: false, withoutDrums: false, hasDrums: true }), true);
setDefaultMetronome('off');

console.log('practiceDefaults ok');
