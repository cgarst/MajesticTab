// Run with: node --test tests/iosBackgroundTask.test.mjs
// src/utils/iosBackgroundTask.js: the page's side of the iPhone's continued processing task (src-tauri/src/library_task_ios.rs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { startIosBackgroundTask } from '../src/utils/iosBackgroundTask.js';
import { startBackgroundTask } from '../src/utils/backgroundTask.js';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)';
async function withDevice({ ua, tauri }, run) {
    const hadNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), hadWin = globalThis.window;
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: ua, platform: 'iPhone', maxTouchPoints: 5 }, configurable: true });
    globalThis.window = tauri ? { __TAURI__: { core: { invoke: tauri } } } : {};
    try { await run(); } finally {
        if (hadNav) Object.defineProperty(globalThis, 'navigator', hadNav); else delete globalThis.navigator;
        globalThis.window = hadWin;
    }
}

test('on an iPhone in the app: begins, passes progress as thousandths, and ends once', () => {
    const calls = [];
    return withDevice({ ua: IPHONE, tauri: (c, a) => { calls.push([c, a]); return Promise.resolve(); } }, () => {
        const task = startIosBackgroundTask();
        task.update({ percent: 42.34 });
        task.end('done');
        task.end('error');
        task.update({ percent: 90 });
        assert.deepEqual(calls, [
            ['library_task_begin', { kind: 'library', title: 'Indexing your library', subtitle: '' }],
            ['library_task_progress', { done: 423, total: 1000 }],
            ['library_task_end', { succeeded: true }],
        ]);
    });
});

test('startBackgroundTask on iOS passes kind, title, and detail', () => {
    const calls = [];
    return withDevice({ ua: IPHONE, tauri: (c, a) => { calls.push([c, a]); return Promise.resolve(); } }, () => {
        const task = startBackgroundTask({ kind: 'sync', title: 'Mapping tabs', detail: '1 of 4' });
        task.update({ percent: 25 });
        task.end('done');
        assert.deepEqual(calls, [
            ['library_task_begin', { kind: 'sync', title: 'Mapping tabs', subtitle: '1 of 4' }],
            ['library_task_progress', { done: 250, total: 1000 }],
            ['library_task_end', { succeeded: true }],
        ]);
    });
});

test('startBackgroundTask on iOS invokes onCancel on expiration and unlistens on end', async () => {
    const handlers = new Map();
    let unlistened = 0;
    let cancelled = 0;
    await withDevice({ ua: IPHONE, tauri: () => Promise.resolve() }, async () => {
        globalThis.window.__TAURI__.event = {
            listen: (name, fn) => {
                handlers.set(name, fn);
                return Promise.resolve(() => { unlistened += 1; handlers.delete(name); });
            },
        };
        const task = startBackgroundTask({ kind: 'split', title: 'Separating instruments', onCancel: () => { cancelled += 1; } });
        await Promise.resolve();
        handlers.get('background-task-expired')?.();
        assert.equal(cancelled, 1);
        task.end('cancelled');
        assert.equal(unlistened, 1);
    });
});

test('a failed read ends the task as not succeeded', () => {
    const calls = [];
    return withDevice({ ua: IPHONE, tauri: (c, a) => { calls.push([c, a]); return Promise.reject(new Error('x')); } }, () => {
        startIosBackgroundTask().end('error');
        assert.deepEqual(calls.at(-1), ['library_task_end', { succeeded: false }]);
    });
});

test('not on an iPhone, or not in the app: nothing is called', () => {
    const calls = [];
    const invoke = (c) => { calls.push(c); return Promise.resolve(); };
    return withDevice({ ua: 'Mozilla/5.0 (Windows NT 10.0)', tauri: invoke }, async () => {
        const task = startIosBackgroundTask(); task.update({ percent: 5 }); task.end();
        assert.deepEqual(calls, []);
        globalThis.window = {};
        Object.defineProperty(globalThis, 'navigator', { value: { userAgent: IPHONE, platform: 'iPhone', maxTouchPoints: 5 }, configurable: true });
        const web = startIosBackgroundTask(); web.update({ percent: 5 }); web.end();
        assert.deepEqual(calls, []);
    });
});

test('a song load ends only its own iOS task, and ends none when it was given none', async () => {
    for (const [answer, ends] of [[7, [['library_task_end', { succeeded: true, id: 7 }]]], [0, []]]) {
        const calls = [];
        await withDevice({ ua: IPHONE, tauri: (c, a) => { calls.push([c, a]); return Promise.resolve(answer); } }, async () => {
            startBackgroundTask({ kind: 'song', title: 'Loading song' }).end('done');
            await new Promise((r) => setImmediate(r));
        });
        assert.deepEqual(calls.slice(1), ends);
    }
});
