// Run with: node --test tests/songLoadHold.test.mjs
// src/utils/songLoadHold.js: a slow song read holds one background task; a quick one holds none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { holdForSongLoad, fetchSongFiles, SONG_LOAD_DELAY_MS, SONG_LOAD_LINGER_MS } from '../src/utils/songLoadHold.js';

const tick = () => new Promise((r) => setImmediate(r));

test('a quick read starts no task; slow reads close together share one', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    const had = globalThis.window;
    // canRequestNotificationPermission is asked only when the permission question is about to be put (notificationPermission.js)
    globalThis.window = { AndroidBackgroundTasks: { begin: (id, kind, title, detail) => calls.push(['begin', kind, detail]), update() {}, end: (id, outcome) => calls.push(['end', outcome]), canRequestNotificationPermission: () => { calls.push(['ask']); return false; } } };
    try {
        assert.equal(await holdForSongLoad('A', async () => 1), 1);
        t.mock.timers.tick(SONG_LOAD_DELAY_MS * 2);
        assert.deepEqual(calls, []);

        let done;
        const first = holdForSongLoad('B', () => new Promise((r) => { done = r; }));
        t.mock.timers.tick(SONG_LOAD_DELAY_MS);
        done(); await first;
        t.mock.timers.tick(SONG_LOAD_LINGER_MS - 1);
        const second = holdForSongLoad('B', () => new Promise((_, reject) => { done = reject; }));
        t.mock.timers.tick(SONG_LOAD_LINGER_MS);
        assert.deepEqual(calls, [['begin', 'song', 'B']]);
        done(new Error('gone'));
        await assert.rejects(second);
        await tick();
        t.mock.timers.tick(SONG_LOAD_LINGER_MS);
        assert.deepEqual(calls, [['begin', 'song', 'B'], ['end', 'done'], ['ask']]);   // asked only once the slow load is over
    } finally { globalThis.window = had; }
});

test('on an iPhone, a song in a chosen folder has all its files fetched by the app; other places do not', () => {
    const calls = [];
    const hadWin = globalThis.window, hadNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 }, configurable: true });
    globalThis.window = { __TAURI__: { core: { invoke: async (c, a) => { calls.push([c, a]); } } } };
    try {
        fetchSongFiles({ place: () => ({ kind: 'folder', root: '/cloud/Library' }) }, 'A/B/C', 'C');
        fetchSongFiles({ place: () => ({ kind: 'library-server', chosen: true }) }, 'A/B/C', 'C');
        fetchSongFiles({ place: () => ({ kind: 'folder', root: '/cloud/Library/', chosen: true }) }, 'A/B/C', 'C');
        assert.deepEqual(calls, [['song_fetch', { folder: '/cloud/Library/A/B/C', title: 'C' }]]);
    } finally {
        globalThis.window = hadWin;
        if (hadNav) Object.defineProperty(globalThis, 'navigator', hadNav); else delete globalThis.navigator;
    }
});

test('a download from a library server shows its percentage on the task', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    const had = globalThis.window;
    globalThis.window = { AndroidBackgroundTasks: { begin: () => calls.push('begin'), update: (id, title, detail, percent, indeterminate) => calls.push([detail, percent, indeterminate]), end: () => calls.push('end') } };
    try {
        let progress, done;
        fetchSongFiles({ place: () => ({ kind: 'server', fetchSong: (path, title, onProgress) => { progress = onProgress; return new Promise((r) => { done = r; }); } }) }, 'A/B', 'B');
        progress(10, 100);
        t.mock.timers.tick(SONG_LOAD_DELAY_MS);
        progress(55, 100);
        progress(55.5, 100);
        done(); await tick();
        t.mock.timers.tick(SONG_LOAD_LINGER_MS);
        assert.deepEqual(calls, ['begin', ['B', 10, false], ['B', 55, false], 'end']);
    } finally { globalThis.window = had; }
});
