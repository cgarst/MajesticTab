import test from 'node:test';
import assert from 'node:assert/strict';
import { startBackgroundTask } from '../src/utils/androidBackgroundTask.js';

test('startBackgroundTask is a safe no-op without AndroidBackgroundTasks', () => {
    const prev = globalThis.window;
    try {
        globalThis.window = {};
        const handle = startBackgroundTask({ kind: 'sync', title: 'Syncing' });
        handle.update({ detail: 'Song', percent: 50 });
        handle.end('done', 'Done');
    } finally {
        globalThis.window = prev;
    }
});

test('startBackgroundTask forwards begin, clamped update, idempotent end, and cancel', () => {
    const prev = globalThis.window;
    const calls = [];
    let cancelled = 0;
    try {
        globalThis.window = {
            AndroidBackgroundTasks: {
                begin: (...args) => calls.push(['begin', ...args]),
                update: (...args) => calls.push(['update', ...args]),
                end: (...args) => calls.push(['end', ...args]),
            },
        };
        const handle = startBackgroundTask({
            id: 'task-1',
            kind: 'backup',
            title: 'Backing up',
            detail: 'Starting',
            indeterminate: true,
            onCancel: () => { cancelled += 1; },
        });
        handle.update({ detail: 'Halfway', percent: 142, indeterminate: false });
        globalThis.window.__onBackgroundTaskCancel('task-1');
        handle.end('done', 'Saved');
        handle.end('done', 'Ignored');
        handle.update({ detail: 'After end', percent: 99 });
        globalThis.window.__onBackgroundTaskCancel('task-1');

        assert.deepEqual(calls, [
            ['begin', 'task-1', 'backup', 'Backing up', 'Starting', true, true],
            ['update', 'task-1', '', 'Halfway', 100, false],
            ['end', 'task-1', 'done', 'Saved'],
        ]);
        assert.equal(cancelled, 1);
    } finally {
        globalThis.window = prev;
    }
});
