// Run with: node --test tests/folderLibrarySongsFirstRead.test.mjs
// src/folderLibrarySongs.js: the library page lists the songs read so far during the very first read instead of waiting for all of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { folderLibrarySongs, markFolderLibraryStale } from '../src/folderLibrarySongs.js';

function fakeLibrary({ hasSavedIndex } = {}) {
    let release; const gate = new Promise((r) => { release = r; });
    let done = false, refreshes = 0;
    const lib = {
        enabled: true,
        ...(hasSavedIndex !== undefined ? { hasSavedIndex: async () => hasSavedIndex } : {}),
        refresh() { refreshes++; return gate.then(() => { done = true; return true; }); },
        snapshot: () => (done ? {} : null),
        listSongs: () => (done ? [{ path: 'A/B/One' }, { path: 'A/B/Two' }] : [{ path: 'A/B/One' }]),
        filesStateNow: () => null, getSong: () => null, scoreTabs: () => [], listBooks: () => [], pins: () => [],
        readPins: async () => ({ artists: [], composers: [], pieces: [] }),
    };
    return { lib, release: () => release(), refreshes: () => refreshes };
}

test('wait: false returns what is read so far at once, starts one read, and the read finishing is announced', async () => {
    const { lib, release, refreshes } = fakeLibrary();
    const events = [];
    const had = globalThis.dispatchEvent;
    globalThis.dispatchEvent = (e) => { events.push(e.type); return true; };
    try {
        const toast = () => {};
        const first = await folderLibrarySongs(lib, toast, { wait: false });
        const again = await folderLibrarySongs(lib, toast, { wait: false });
        assert.equal(first.length, 1, 'the songs read so far');
        assert.equal(again.length, 1);
        assert.equal(refreshes(), 1, 'one read, however many times the page asks');
        assert.deepEqual(events, []);
        let waited = false;
        const full = folderLibrarySongs(lib, toast).then((s) => { waited = true; return s; });   // any other caller still waits for the whole read
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(waited, false);
        release();
        assert.equal((await full).length, 2);
        assert.ok(events.includes('folderLibrary:read'));
    } finally { globalThis.dispatchEvent = had; }
});

test('wait: false waits for the cached read when the library is already indexed', async () => {
    markFolderLibraryStale();
    const { lib, release, refreshes } = fakeLibrary({ hasSavedIndex: true });
    const had = globalThis.dispatchEvent;
    globalThis.dispatchEvent = () => true;
    try {
        let settled = false;
        const p = folderLibrarySongs(lib, () => {}, { wait: false }).then((s) => { settled = true; return s; });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(settled, false, 'waits while the already-indexed read finishes');
        assert.equal(refreshes(), 1);
        release();
        const songs = await p;
        assert.equal(songs.length, 2, 'returns the full list at once with no index hero');
    } finally { globalThis.dispatchEvent = had; }
});

test('wait: false lists what is in memory while the folder is read again, and says so only when it changed', async () => {
    const had = globalThis.dispatchEvent;
    const events = [];
    globalThis.dispatchEvent = (e) => { events.push(e.type); return true; };
    try {
        for (const [added, expected] of [[true, true], [false, false]]) {
            markFolderLibraryStale();
            events.length = 0;
            let release; const gate = new Promise((r) => { release = r; });
            let paths = ['A/B/One'];
            const { lib } = fakeLibrary();
            lib.snapshot = () => ({});
            lib.listSongs = () => paths.map((path) => ({ path }));
            lib.refresh = () => gate.then(() => { if (added) paths = ['A/B/One', 'A/B/Two']; return true; });
            assert.equal((await folderLibrarySongs(lib, () => {}, { wait: false })).length, 1, 'does not wait for the read');
            release();
            await new Promise((r) => setTimeout(r, 15));
            assert.equal(events.includes('folderLibrary:changed'), expected);
        }
    } finally { globalThis.dispatchEvent = had; }
});
