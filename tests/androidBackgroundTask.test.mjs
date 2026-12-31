import test from 'node:test';
import assert from 'node:assert/strict';
import { startBackgroundTask, askToShowBackgroundTasks } from '../src/utils/backgroundTask.js';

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

function createMockDom() {
    const elements = [];
    const makeEl = (tag) => {
        const listeners = new Map();
        const classes = new Set();
        const el = {
            tagName: tag.toUpperCase(),
            id: '',
            className: '',
            innerHTML: '',
            style: {},
            children: [],
            isConnected: true,
            classList: {
                add: (c) => classes.add(c),
                contains: (c) => classes.has(c),
            },
            appendChild: (child) => { el.children.push(child); elements.push(child); return child; },
            remove: () => { el.isConnected = false; },
            focus: () => {},
            addEventListener: (ev, fn) => {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(fn);
            },
            dispatch: (ev, eventObj = {}) => {
                for (const fn of listeners.get(ev) || []) fn(eventObj);
            },
            querySelectorAll: (sel) => {
                if (sel === '[data-notif-dismiss]') {
                    return el._dismissBtns || (el._dismissBtns = [makeEl('button'), makeEl('button')]);
                }
                return [];
            },
            querySelector: (sel) => {
                if (sel === '[data-notif-continue]') {
                    return el._continueBtn || (el._continueBtn = makeEl('button'));
                }
                return null;
            },
        };
        return el;
    };
    const body = makeEl('body');
    const doc = {
        body,
        activeElement: null,
        createElement: (tag) => makeEl(tag),
        getElementById: (id) => elements.find((e) => e.id === id && e.isConnected) || null,
        addEventListener: () => {},
        removeEventListener: () => {},
    };
    return { doc, body };
}

function createMockStorage() {
    const store = new Map();
    return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
    };
}

test('notification permission: library tasks never prompt, and Not now suppresses future prompts without requesting', () => {
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    const prevStorage = globalThis.localStorage;
    const prevMatchMedia = globalThis.matchMedia;
    try {
        const { doc, body } = createMockDom();
        globalThis.document = doc;
        globalThis.localStorage = createMockStorage();
        globalThis.matchMedia = () => ({ matches: true });
        let requested = 0;
        globalThis.window = {
            AndroidBackgroundTasks: {
                begin: () => {},
                update: () => {},
                end: () => {},
                canRequestNotificationPermission: () => true,
                requestNotificationPermission: () => { requested += 1; },
            },
        };

        startBackgroundTask({ kind: 'library', title: 'Indexing your library' });
        assert.equal(body.children.length, 0);
        assert.equal(requested, 0);

        startBackgroundTask({ kind: 'backup', title: 'Backing up' });
        assert.equal(body.children.length, 1);
        const modal = body.children[0];
        assert.match(modal.innerHTML, /Allow task notifications/);
        assert.equal(requested, 0);

        // Dismiss with "Not now"
        modal.querySelectorAll('[data-notif-dismiss]')[1].dispatch('click');
        assert.equal(requested, 0);
        assert.equal(globalThis.localStorage.getItem('majestictab_notif_prompted'), '1');

        // Subsequent user task should not prompt again
        startBackgroundTask({ kind: 'split', title: 'Separating instruments' });
        assert.equal(body.children.length, 1);
        assert.equal(requested, 0);
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        globalThis.localStorage = prevStorage;
        globalThis.matchMedia = prevMatchMedia;
    }
});

test('notification permission: Continue marks prompted and triggers system permission request', () => {
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    const prevStorage = globalThis.localStorage;
    const prevMatchMedia = globalThis.matchMedia;
    try {
        const { doc, body } = createMockDom();
        globalThis.document = doc;
        globalThis.localStorage = createMockStorage();
        globalThis.matchMedia = () => ({ matches: true });
        let requested = 0;
        globalThis.window = {
            AndroidBackgroundTasks: {
                begin: () => {},
                update: () => {},
                end: () => {},
                canRequestNotificationPermission: () => true,
                requestNotificationPermission: () => { requested += 1; },
            },
        };

        startBackgroundTask({ kind: 'sync', title: 'Mapping tabs' });
        assert.equal(body.children.length, 1);
        const modal = body.children[0];
        assert.equal(requested, 0);

        modal.querySelector('[data-notif-continue]').dispatch('click');
        assert.equal(requested, 1);
        assert.equal(globalThis.localStorage.getItem('majestictab_notif_prompted'), '1');
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        globalThis.localStorage = prevStorage;
        globalThis.matchMedia = prevMatchMedia;
    }
});

test('askToShowBackgroundTasks asks once, for work whose task does not ask by itself', () => {
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    const prevStorage = globalThis.localStorage;
    try {
        const { doc, body } = createMockDom();
        globalThis.document = doc;
        globalThis.localStorage = createMockStorage();
        globalThis.window = {};
        askToShowBackgroundTasks();
        assert.equal(body.children.length, 0);

        globalThis.window = { AndroidBackgroundTasks: { canRequestNotificationPermission: () => true } };
        askToShowBackgroundTasks();
        askToShowBackgroundTasks();
        assert.equal(body.children.length, 1);
        body.children[0].querySelectorAll('[data-notif-dismiss]')[0].dispatch('click');
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        globalThis.localStorage = prevStorage;
    }
});
