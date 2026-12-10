// Run with: node --test tests/sourceKind.test.mjs
// Whether a search provider is declared as an API or a website.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };

test('custom providers follow their declared isApi flag, and built-ins are always websites', async () => {
    const { isApiSource } = await import('../src/webSearch.js');
    assert.equal(isApiSource(null), false);
    assert.equal(isApiSource({ id: 's1', isSeed: false }), false);
    assert.equal(isApiSource({ id: 's1', isSeed: false, isApi: false }), false);
    assert.equal(isApiSource({ id: 's1', isSeed: false, isApi: true }), true);
    assert.equal(isApiSource({ id: 'duckduckgo', isSeed: true, isApi: true }), false);
});
