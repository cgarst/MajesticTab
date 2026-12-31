// webReadOnly.js: what a browser marks on the page while the computer has Allow changes off
import test from 'node:test';
import assert from 'node:assert/strict';
import { initWebReadOnly, READ_ONLY_CLASS } from '../src/webReadOnly.js';

function page(remote) {
    const classes = new Set();
    const on = {};
    const win = { __MT_REMOTE__: remote, addEventListener: (type, fn) => { on[type] = fn; } };
    const doc = {
        documentElement: { classList: { add: (c) => classes.add(c), contains: (c) => classes.has(c), toggle: (c, yes) => (yes ? classes.add(c) : classes.delete(c)) } },
        addEventListener: () => {},
    };
    return { win, doc, on, readOnly: () => classes.has(READ_ONLY_CLASS) };
}

test('the page is read-only until the computer allows changes, and follows the switch', async () => {
    let allowed = false;
    const p = page({ allowsChanges: async () => allowed });
    await initWebReadOnly(p);
    assert.equal(p.readOnly(), true);
    allowed = true;
    await p.on.focus();
    await new Promise((r) => setImmediate(r));
    assert.equal(p.readOnly(), false);
});

test('outside web access nothing is marked', async () => {
    const p = page(undefined);
    await initWebReadOnly(p);
    assert.equal(p.readOnly(), false);
});

test('a library server: marked from its last answer, then asked again, but not on every return', async (t) => {
    let saved = JSON.stringify({ url: 'fake:exec', key: '', readOnly: true });
    globalThis.localStorage = { getItem: () => saved };
    t.after(() => { delete globalThis.localStorage; });
    let allowed = false, asked = 0, time = 0;
    const p = page(undefined);
    const ready = initWebReadOnly({ ...p, askServer: async () => { asked++; return allowed; }, now: () => time });
    assert.equal(p.readOnly(), true);
    await ready;
    allowed = true;
    await p.on.focus();
    assert.equal(asked, 1);
    time = 61000;
    await p.on.focus();
    await new Promise((r) => setImmediate(r));
    assert.equal(p.readOnly(), false);
    saved = null;
    const local = page(undefined);
    await initWebReadOnly(local);
    assert.equal(local.readOnly(), false);
});
