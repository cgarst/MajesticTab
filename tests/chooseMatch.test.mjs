import test from 'node:test';
import assert from 'node:assert/strict';

function createDom() {
    const byId = new Map();
    const docListeners = new Map();

    const makeEl = (tag = 'div') => {
        const classes = new Set();
        const listeners = new Map();
        const children = [];
        let html = '';
        const el = {
            tagName: tag.toUpperCase(),
            id: '',
            type: '',
            className: '',
            textContent: '',
            style: {},
            children,
            classList: {
                add: (...cs) => cs.forEach((c) => classes.add(c)),
                remove: (...cs) => cs.forEach((c) => classes.delete(c)),
                contains: (c) => classes.has(c),
            },
            setAttribute() {},
            focus() {},
            appendChild(child) {
                children.push(child);
                if (child.id) byId.set(child.id, child);
                return child;
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            click() {
                for (const fn of listeners.get('click') || []) fn({ target: el });
            },
            querySelector(sel) {
                if (sel === '#chooseMatchSub') return el._sub;
                if (sel === '#chooseMatchLength') return el._length;
                if (sel === '.match-list') return el._list;
                if (sel === '#chooseMatchSkip') return el._skip;
                if (sel === '#chooseMatchCancel') return el._cancel;
                if (sel === '.match-row') return el._list?.children[0]?.children[0] || null;
                return null;
            },
            get innerHTML() {
                return html;
            },
            set innerHTML(val) {
                html = val;
                el._sub = makeEl('div');
                el._length = makeEl('div');
                el._list = makeEl('div');
                el._cancel = val.includes('id="chooseMatchCancel"') ? makeEl('button') : null;
                el._skip = val.includes('id="chooseMatchSkip"') ? makeEl('button') : null;
            },
        };
        return el;
    };

    const body = makeEl('body');
    globalThis.document = {
        body,
        createElement: (tag) => makeEl(tag),
        getElementById: (id) => byId.get(id) || null,
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = docListeners.get(type);
            if (list) docListeners.set(type, list.filter((f) => f !== fn));
        },
        dispatchKey(key) {
            for (const fn of docListeners.get('keydown') || []) fn({ key });
        },
    };
}

const sampleOptions = [
    { label: 'Song One', detail: 'Artist A', value: 'v1' },
    { label: 'Song Two', detail: 'Artist B', value: 'v2' },
];

test('chooseMatch omits Skip by default and resolves null on Cancel', async () => {
    createDom();
    const { chooseMatch } = await import('../src/urlImport/chooseMatch.js');
    const p = chooseMatch({ title: 'Source', query: 'Song', options: sampleOptions });
    const modal = globalThis.document.getElementById('chooseMatchModal');
    assert.equal(modal.querySelector('#chooseMatchSkip'), null);
    modal.querySelector('#chooseMatchCancel').click();
    assert.equal(await p, null);
});

test('chooseMatch shows Skip when canSkip is true and resolves SKIP_MATCH on Skip', async () => {
    createDom();
    const { chooseMatch, SKIP_MATCH } = await import('../src/urlImport/chooseMatch.js');
    const p = chooseMatch({ title: 'Source', query: 'Song', options: sampleOptions, canSkip: true });
    const modal = globalThis.document.getElementById('chooseMatchModal');
    const skipBtn = modal.querySelector('#chooseMatchSkip');
    assert.ok(skipBtn, 'Skip button should be present');
    skipBtn.click();
    assert.equal(await p, SKIP_MATCH);
});

test('chooseMatch resolves option value on row click and null on Escape even with canSkip', async () => {
    createDom();
    const { chooseMatch } = await import('../src/urlImport/chooseMatch.js');

    const p1 = chooseMatch({ title: 'Source', query: 'Song', options: sampleOptions, canSkip: true });
    const modal = globalThis.document.getElementById('chooseMatchModal');
    modal.querySelector('.match-row').click();
    assert.equal(await p1, 'v1');

    const p2 = chooseMatch({ title: 'Source', query: 'Song', options: sampleOptions, canSkip: true });
    globalThis.document.dispatchKey('Escape');
    assert.equal(await p2, null);
});

test('chooseMatch offers Preview only for a match with a page, and stays open', async () => {
    createDom();
    const { chooseMatch } = await import('../src/urlImport/chooseMatch.js');
    const opened = [];
    globalThis.window = { __TAURI__: { opener: { openUrl: async (url) => opened.push(url) } } };
    let picked = 'none';
    const p = chooseMatch({ title: 'Source', query: 'Song', options: sampleOptions, pageLink: (v) => (v === 'v1' ? 'page-v1' : '') });
    p.then((v) => { picked = v; });
    const modal = globalThis.document.getElementById('chooseMatchModal');
    const [first, second] = modal.querySelector('.match-list').children;
    assert.equal(second.children.length, 1);
    first.children[1].click();
    await Promise.resolve();
    assert.deepEqual(opened, ['page-v1']);
    assert.equal(picked, 'none');
    globalThis.document.dispatchKey('Escape');
    assert.equal(await p, null);
    delete globalThis.window;
});
