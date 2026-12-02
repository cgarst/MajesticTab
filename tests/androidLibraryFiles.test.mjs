// Run with: node --test tests/androidLibraryFiles.test.mjs
// The Android "Show the library in the Files app" switch: on by default, device-local, and told to the native bridge with the library folder.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.window = globalThis;
const { androidLibraryFilesAvailable, isAndroidLibraryFilesOn, shareLibraryFolder, setAndroidLibraryFilesOn } = await import('../src/androidLibraryFiles.js');

test('without the bridge (desktop, iOS, browser) nothing is available and nothing throws', () => {
    delete globalThis.AndroidLibraryFiles;
    assert.equal(androidLibraryFilesAvailable(), false);
    assert.equal(shareLibraryFolder('/data/x/library'), false);
    assert.equal(setAndroidLibraryFilesOn(false, '/data/x/library'), false);
});

test('on by default, and the folder is passed to the bridge with the switch', () => {
    store.clear();
    const calls = [];
    globalThis.AndroidLibraryFiles = { configure: (root, on) => { calls.push([root, on]); return true; } };
    assert.equal(androidLibraryFilesAvailable(), true);
    assert.equal(isAndroidLibraryFilesOn(), true);
    assert.equal(shareLibraryFolder('/data/x/library'), true);
    assert.deepEqual(calls.at(-1), ['/data/x/library', true]);
    setAndroidLibraryFilesOn(false, '/data/x/library');
    assert.equal(isAndroidLibraryFilesOn(), false);
    assert.deepEqual(calls.at(-1), ['/data/x/library', false]);
    assert.equal(shareLibraryFolder('/data/x/library'), true);
    assert.deepEqual(calls.at(-1), ['/data/x/library', false], 'a later start keeps the switch off');
});

test('the switch is a device setting: its key is not in the backup', async () => {
    const { BACKUP_SETTINGS_KEYS } = await import('../src/backupRestore.js').catch(() => ({}));
    if (BACKUP_SETTINGS_KEYS) assert.ok(![...BACKUP_SETTINGS_KEYS].includes('majestictab_android_library_files'));
});

test('a bridge that throws or refuses is not an error', () => {
    globalThis.AndroidLibraryFiles = { configure: () => { throw new Error('native'); } };
    assert.equal(shareLibraryFolder('/data/x/library'), false);
    globalThis.AndroidLibraryFiles = { configure: () => false };
    assert.equal(shareLibraryFolder('/data/x/library'), false);
});
