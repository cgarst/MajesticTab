// Run with: node --test tests/folderLibraryResumeCleanup.test.mjs
// Resume positions of songs that left the tree are dropped after a successful tree read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setDeviceLocalStorage, deviceLocalSet, deviceLocalGet, DEVICE_LOCAL_KEY } from '../src/folderLibraryPlayer.js';
import { saveFolderResume, readFolderResume, dropStaleResume } from '../src/folderLibraryResume.js';

const mem = new Map();
const device = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };

test('drops resume entries for paths not listed; keeps listed ones and other device-local entries', () => {
    mem.clear(); setDeviceLocalStorage(device);
    saveFolderResume({ lastBar: 3, totalBars: 9 }, 'A/B/Here');
    saveFolderResume({ lastBar: 4, totalBars: 9 }, 'A/B/Gone');
    deviceLocalSet('stems_A/B/Gone', '{"x":1}');
    assert.equal(dropStaleResume(['A/B/Here']), 1);
    assert.ok(readFolderResume('A/B/Here'));
    assert.equal(readFolderResume('A/B/Gone'), null);
    assert.equal(deviceLocalGet('stems_A/B/Gone'), '{"x":1}');
    assert.ok(mem.get(DEVICE_LOCAL_KEY));
});

test('an empty list drops nothing', () => {
    mem.clear(); setDeviceLocalStorage(device);
    saveFolderResume({ lastBar: 3, totalBars: 9 }, 'A/B/Here');
    assert.equal(dropStaleResume([]), 0);
    assert.equal(dropStaleResume(null), 0);
    assert.ok(readFolderResume('A/B/Here'));
});

test('source: the pass runs after a successful tree read, in its own try', () => {
    const s = readFileSync(new URL('../src/folderLibrarySongs.js', import.meta.url), 'utf8');
    assert.match(s, /dropStaleResume\(lib\.listSongs\(\)\.map/);
});
