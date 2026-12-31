// webRemote.js: the page a browser gets from the desktop app's web access
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/webRemote.js', import.meta.url), 'utf8');

// An insecure context: crypto has random numbers only
function load(fetch) {
    const crypto = { getRandomValues: (a) => globalThis.crypto.getRandomValues(a) };
    const window = { crypto, fetch, URLSearchParams, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView, Int32Array };
    vm.createContext(window);
    vm.runInContext(source, window);
    return window;
}

test('the hashes a browser lacks over http match the real ones', async () => {
    const { crypto } = load();
    for (const length of [0, 1, 55, 56, 63, 64, 65, 1000, 100_000]) {
        const data = Uint8Array.from({ length }, (_, i) => (i * 31) % 256);
        for (const [name, node] of [['SHA-1', 'sha1'], ['SHA-256', 'sha256']]) {
            const got = Buffer.from(await crypto.subtle.digest(name, data)).toString('hex');
            assert.equal(got, createHash(node).update(data).digest('hex'), `${name} of ${length} bytes`);
        }
    }
    assert.match(crypto.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('spaces and plus signs in a path arrive as written, and large writes go in pieces', async () => {
    const calls = [];
    const window = load(async (url, options) => {
        calls.push({ url, body: options.body });
        return { ok: true, status: 200, json: async () => null };
    });
    await window.__MT_REMOTE__.fs.writeFile('/library/A B/C + D.gp', new Uint8Array(5 * 1024 * 1024));
    assert.equal(window.__TAURI__, undefined);
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /path=%2Flibrary%2FA%20B%2FC%20%2B%20D\.gp&offset=0$/);
    assert.match(calls[1].url, /offset=4194304$/);
});

test('the Allow changes switch is asked of the computer each time', async () => {
    let changes = false;
    const window = load(async (url) => {
        assert.match(url, /^\/__web\/allows\?/);
        return { ok: true, status: 200, json: async () => ({ changes }) };
    });
    assert.equal(await window.__MT_REMOTE__.allowsChanges(), false);
    changes = true;
    assert.equal(await window.__MT_REMOTE__.allowsChanges(), true);
});

test('the library rules are asked of the computer, and a refusal is an error', async () => {
    const calls = [];
    const window = load(async (url, options) => {
        calls.push({ url, method: options.method, body: JSON.parse(options.body) });
        return calls.length === 1 ? { ok: true, status: 200, json: async () => 'sg-Stems' } : { ok: false, status: 400, json: async () => ({ error: 'Unknown library rule: x' }) };
    });
    assert.equal(await window.__MT_REMOTE__.libraryRules('stemGroupId', { dir: 'Stems' }), 'sg-Stems');
    assert.match(calls[0].url, /^\/__web\/rules\?/);
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, { op: 'stemGroupId', args: { dir: 'Stems' } });
    await assert.rejects(window.__MT_REMOTE__.libraryRules('x', {}), /Unknown library rule/);
});
