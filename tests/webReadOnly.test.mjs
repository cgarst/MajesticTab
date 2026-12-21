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
