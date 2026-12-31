// tests/phoneLibraryFolder.test.mjs
// The phone library folder choice (src/phoneLibraryFolder.js) with fake platforms, and the iOS hooks of the native folder store.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createNativeFolderStore } from '../src/storage/folderStore.js';
import { looksLikeCopy, copyOriginalName } from '../src/storage/unmappedFiles.js';
import { nodeTauriFs } from './storage/fakes.mjs';
import { makeFakeAfs } from './storage/fakeAfs.mjs';

function platform(ua, invoke) {
    const store = new Map();
    globalThis.window = { __TAURI__: { core: { invoke }, fs: {} } };
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: ua, maxTouchPoints: 5 }, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) }, configurable: true });
}
const fresh = async () => { const m = await import('../src/phoneLibraryFolder.js'); m.resetPhoneFolderState(); m.setAndroidFsForTests(null); return m; };

test('ios: restore ok gives a path; lost keeps the default and the record; none is the default', async () => {
    const m = await fresh();
    let reply = { state: 'ok', path: '/p/Lib', name: 'Lib', via: 'plain' };
    platform('iPhone', async (cmd) => {
        if (cmd === 'plugin:ios-folder|save') return null;   // the folder's own copy of the bookmark
        assert.equal(cmd, 'plugin:ios-folder|restore'); return reply;
    });
    assert.deepEqual(await m.phoneFolderState(), { kind: 'path', path: '/p/Lib', name: 'Lib', via: 'plain' });
    m.resetPhoneFolderState(); reply = { state: 'lost', name: 'Lib', reason: 'gone' };
    assert.equal((await m.phoneFolderState()).kind, 'lost');
    m.resetPhoneFolderState(); reply = { state: 'none' };
    assert.equal((await m.phoneFolderState()).kind, 'none');
});

test('ios: a plugin that fails is not a lost folder for someone who never chose one', async () => {
    const m = await fresh();
    platform('iPhone', async () => { throw new Error('no plugin'); });
    assert.equal((await m.phoneFolderState()).kind, 'none');
});

test('android: the saved folder is used while the permission holds, and lost when it was revoked', async () => {
    const m = await fresh();
    platform('Android', async () => null);
    const uri = { uri: 'content://x/tree/1/document/1' };
    let granted = true;
    m.setAndroidFsForTests({
        showOpenDirPicker: async () => uri, persistPickerUriPermission: async () => {}, releasePersistedPickerUriPermission: async () => true,
        getMetadata: async () => ({ name: 'Sync' }), readDir: async () => [{ name: 'Artist' }],
        checkPersistedPickerUriPermission: async () => granted,
    });
    const out = await m.pickPhoneFolder();
    assert.equal(out.found.library, false);
    await m.adoptPhoneFolder(out.pick);
    assert.equal((await m.phoneFolderState()).kind, 'saf');
    granted = false; m.resetPhoneFolderState();
    assert.equal((await m.phoneFolderState()).kind, 'lost');
    await m.useDefaultPhoneFolder();
    assert.equal((await m.phoneFolderState()).kind, 'none');
});

test('resume: a rescan runs when the app comes back, at most every few seconds', async () => {
    const m = await fresh(); m.resetResumeForTests();
    let t = 100000, runs = 0, handler;
    const doc = { visibilityState: 'visible', addEventListener: (_, h) => { handler = h; } };
    assert.equal(m.bindRescanOnResume(async () => { runs++; }, { kind: 'saf' }, { doc, now: () => t }), true);
    assert.equal(m.bindRescanOnResume(async () => {}, { kind: 'saf' }, { doc, now: () => t }), false);
    await handler(); await handler(); assert.equal(runs, 1);
    t += 5000; await handler(); assert.equal(runs, 2);
    doc.visibilityState = 'hidden'; t += 9000; await handler(); assert.equal(runs, 2);
});

test('ios coordination: writes, moves and deletes go through the coordinator, and a failed read is fetched and read again', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-coord-'));
    const calls = [];
    let evicted = true;
    const coordinate = {
        replace: async (partial, target) => { calls.push('replace'); await fsp.rename(partial, target); },
        move: async (a, b) => { calls.push('move'); await fsp.rename(a, b); },
        remove: async (p) => { calls.push('remove'); await fsp.rm(p); },
        fetch: async () => { calls.push('fetch'); evicted = false; },
    };
    const fs = { ...nodeTauriFs, readFile: async (p) => { if (p.endsWith('late.bin') && evicted) return new Uint8Array(0); return nodeTauriFs.readFile(p); } };
    const s = createNativeFolderStore(dir, { fs, rootName: null, coordinate });
    await s.open({ create: true });
    await s.write('a/f.bin', new Uint8Array([1, 2]));
    await s.move('a/f.bin', 'a/g.bin');
    await s.delete('a/g.bin');
    assert.deepEqual(calls, ['replace', 'move', 'remove']);
    await s.write('late.bin', new Uint8Array([7]));
    assert.deepEqual([...await s.read('late.bin')], [7]);
    assert.equal(calls.at(-1), 'fetch');
});

test('ios listing: iCloud placeholders come back from the one-call listing as evicted files', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-list-'));
    const s = createNativeFolderStore(dir, {
        fs: nodeTauriFs, rootName: null, icloud: { listsEvicted: true },
        listTree: async (_d, _p, stubs) => { assert.equal(stubs, true); return [{ path: 'A/x.gp5', size: 0, evicted: true }, { path: 'A/y.gp5', size: 3, mtime: 1700000000000, ino: 9 }]; },
    });
    const rows = await s.list();
    assert.equal(rows[0].version, 'evicted');
    assert.equal(rows[1].version, '1700000000000:3:9');
});

test('conflict copies from sync tools are recognised as copies of the original, never merged', () => {
    for (const [n, o] of [['S.sync-conflict-20240131-101500-ABC1234.gp5', 'S.gp5'], ["S (Corey's conflicted copy 2024-01-31).gp5", 'S.gp5'], ['S (1).gp5', 'S.gp5']]) {
        assert.equal(looksLikeCopy(n), true); assert.equal(copyOriginalName(n), o);
    }
    assert.equal(looksLikeCopy('Opus 2.gp5'), false);
});

test('ios icloud: the app\'s iCloud folder is kept as a record, found at each start, and lost when iCloud is off', async () => {
    let root = '/icloud/Documents';
    const calls = [];
    platform('iPhone', async (cmd) => { calls.push(cmd); if (cmd === 'icloud_drive_root') return root; return { state: 'none' }; });
    globalThis.window.__TAURI__.fs = { readDir: async () => [{ name: '_library' }, { name: '.hidden' }] };
    const m = await fresh();
    const out = await m.inspectIcloudFolder();
    assert.deepEqual(out, { pick: { kind: 'icloud', name: 'iCloud Drive', path: root }, found: { names: ['_library'], empty: false, library: true } });
    await m.adoptPhoneFolder(out.pick);
    assert.deepEqual(JSON.parse(localStorage.getItem(m.PHONE_FOLDER_KEY)), { kind: 'icloud', name: 'iCloud Drive' });
    assert.deepEqual(await m.phoneFolderState(), { kind: 'icloud', path: root, name: 'iCloud Drive' });
    assert.ok(!calls.includes('plugin:ios-folder|restore'), 'the Files grant is not consulted for the iCloud folder');
    root = null; m.resetPhoneFolderState();
    assert.equal((await m.phoneFolderState()).kind, 'lost');
    assert.ok(localStorage.getItem(m.PHONE_FOLDER_KEY), 'the choice is kept for when iCloud comes back');
});

test('resume: window focus and periodic ticks rescan only when visible, open, and not overlapping', async () => {
    const m = await fresh(); m.resetResumeForTests();
    let t = 100000, runs = 0, visHandler, focusHandler, tickFn, cleared = false, open = false;
    let release;
    const doc = { visibilityState: 'visible', addEventListener: (ev, h) => { if (ev === 'visibilitychange') visHandler = h; } };
    const win = { addEventListener: (ev, h) => { if (ev === 'focus') focusHandler = h; } };
    const setIntervalFn = (fn) => { tickFn = fn; return 42; };
    const clearIntervalFn = (id) => { if (id === 42) cleared = true; };

    assert.equal(m.bindRescanOnResume(
        () => new Promise((resolve) => { runs++; release = resolve; }),
        { kind: 'none' },
        { doc, win, now: () => t, isLibraryOpen: () => open, setIntervalFn, clearIntervalFn, intervalMs: 45000 },
    ), true);

    // Focus triggers a rescan, and a concurrent visibilitychange does not overlap while in flight
    const p1 = focusHandler();
    await Promise.resolve();
    assert.equal(runs, 1);
    t += 10000;
    await visHandler();
    assert.equal(runs, 1);
    release();
    await p1;

    // Periodic tick does nothing while the library screen is closed (e.g. score view)
    t += 45000;
    await tickFn();
    assert.equal(runs, 1);

    // Periodic tick rescans when visible and the library screen is open
    open = true;
    t += 45000;
    const p2 = tickFn();
    await Promise.resolve();
    assert.equal(runs, 2);
    release();
    await p2;

    // Hidden document skips periodic tick
    doc.visibilityState = 'hidden';
    t += 45000;
    await tickFn();
    assert.equal(runs, 2);

    m.resetResumeForTests();
    assert.equal(cleared, true);
});
