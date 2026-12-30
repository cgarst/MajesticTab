// Run with: node --test tests/songLoadHold.test.mjs
// src/utils/songLoadHold.js: a slow song read holds one background task; a quick one holds none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { holdForSongLoad, SONG_LOAD_DELAY_MS, SONG_LOAD_LINGER_MS } from '../src/utils/songLoadHold.js';

const tick = () => new Promise((r) => setImmediate(r));

test('a quick read starts no task; slow reads close together share one', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    const had = globalThis.window;
    globalThis.window = { AndroidBackgroundTasks: { begin: (id, kind, title, detail) => calls.push(['begin', kind, detail]), update() {}, end: (id, outcome) => calls.push(['end', outcome]) } };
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
        assert.deepEqual(calls, [['begin', 'song', 'B'], ['end', 'done']]);
    } finally { globalThis.window = had; }
});
