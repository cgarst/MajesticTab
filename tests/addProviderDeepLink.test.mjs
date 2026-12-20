import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

const store = {};
globalThis.localStorage = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem(k, v) { store[k] = String(v); },
    removeItem(k) { delete store[k]; },
    clear() { for (const k of Object.keys(store)) delete store[k]; },
};

const {
    getSources,
    SOURCES_STORAGE_KEY,
    addSearchProvider,
    addSearchProviderFromDeepLink,
} = await import('../src/webSearch.js');

beforeEach(() => {
    globalThis.localStorage.clear();
});

test('adds a new web search provider from a majestictab://add-provider deeplink', () => {
    const res = addSearchProviderFromDeepLink(
        'majestictab://add-provider?name=My%20Tabs&url=https%3A%2F%2Ftabs.example.org%2Fsearch%3Fq%3D%25s'
    );
    assert.equal(res.added, true);
    assert.equal(res.source.name, 'My Tabs');
    assert.equal(res.source.urlTemplate, 'https://tabs.example.org/search?q=%s');
    assert.equal(res.source.isApi, false);
    assert.equal(res.source.tabWords, '');
    assert.equal(res.source.forTab, true);
    assert.equal(res.source.isSeed, false);

    const sources = getSources();
    assert.equal(sources.some((s) => s.urlTemplate === 'https://tabs.example.org/search?q=%s'), true);
});

test('does not add a duplicate provider when URL already exists (even with host case or root slash differences)', () => {
    const first = addSearchProviderFromDeepLink(
        'majestictab://add-provider?name=Example&url=https%3A%2F%2Fexample.com%2Fsearch%3Fq%3D%25s'
    );
    assert.equal(first.added, true);
    const countAfterFirst = getSources().length;

    const dup = addSearchProviderFromDeepLink(
        'majestictab://add-provider?name=Different%20Name&url=https%3A%2F%2FEXAMPLE.COM%2Fsearch%3Fq%3D%25s'
    );
    assert.equal(dup.added, false);
    assert.equal(dup.reason, 'exists');
    assert.equal(dup.source.id, first.source.id);
    assert.equal(getSources().length, countAfterFirst);
});

test('does not duplicate built-in providers', () => {
    const countBefore = getSources().length;
    const dup = addSearchProviderFromDeepLink(
        'majestictab://add-provider?name=DDG&url=https%3A%2F%2Fduckduckgo.com%3Fq%3D%25s'
    );
    assert.equal(dup.added, false);
    assert.equal(dup.reason, 'exists');
    assert.equal(dup.source.id, 'duckduckgo');
    assert.equal(getSources().length, countBefore);
});

test('supports API providers, includeSearchWords=0, triple slash, and fallback name', () => {
    const res = addSearchProviderFromDeepLink(
        'majestictab:///add-search-provider?url=https%3A%2F%2Fapi.example.net%2Fv1%2Ftabs%3Fq%3D%25s&api=1&words=0'
    );
    assert.equal(res.added, true);
    assert.equal(res.source.name, 'api.example.net');
    assert.equal(res.source.isApi, true);
    assert.equal(res.source.tabWords, '');
    assert.equal(res.source.forAudio, true, 'an API provider is for audio too until it is turned off');
});

test('rejects missing or non-http(s) URLs without modifying stored providers', () => {
    const before = JSON.stringify(getSources());
    const missing = addSearchProviderFromDeepLink('majestictab://add-provider?name=Empty');
    assert.equal(missing.added, false);
    assert.equal(missing.reason, 'invalid');

    const badScheme = addSearchProviderFromDeepLink('majestictab://add-provider?url=javascript%3Aalert(1)');
    assert.equal(badScheme.added, false);
    assert.equal(badScheme.reason, 'invalid');

    assert.equal(localStorage.getItem(SOURCES_STORAGE_KEY), before);
});

test('ignores unrelated majestictab:// deeplinks and non-majestictab URLs', () => {
    assert.equal(addSearchProviderFromDeepLink('majestictab://open?url=https%3A%2F%2Fexample.com%2Fsong.gp5'), null);
    assert.equal(addSearchProviderFromDeepLink('https://example.com/add-provider?url=https://a.example'), null);
});

test('addSearchProvider deduplicates by explicit id as well', () => {
    const a = addSearchProvider({ id: 'custom-1', name: 'One', urlTemplate: 'https://one.example/q=%s' });
    assert.equal(a.added, true);
    const b = addSearchProvider({ id: 'custom-1', name: 'Two', urlTemplate: 'https://two.example/q=%s' });
    assert.equal(b.added, false);
    assert.equal(b.reason, 'exists');
});

test('default=1 makes a newly added provider the default', () => {
    const res = addSearchProviderFromDeepLink(
        'majestictab://add-provider?name=Preferred&url=https%3A%2F%2Fpreferred.example%2Fsearch%3Fq%3D%25s&default=1'
    );
    assert.equal(res.added, true);
    assert.equal(res.madeDefault, true);
    const sources = getSources();
    assert.equal(sources[0].id, res.source.id);
    assert.ok(sources[0].defaultAt > 0);
});

test('makeDefault=true promotes an existing non-default provider without duplicating it', () => {
    const first = addSearchProviderFromDeepLink(
        'majestictab://add-provider?name=LaterDefault&url=https%3A%2F%2Flater.example%2Fsearch%3Fq%3D%25s'
    );
    assert.equal(first.added, true);
    assert.notEqual(getSources()[0].id, first.source.id);
    const count = getSources().length;

    const promoted = addSearchProviderFromDeepLink(
        'majestictab://add-provider?name=LaterDefault&url=https%3A%2F%2Flater.example%2Fsearch%3Fq%3D%25s&makeDefault=true'
    );
    assert.equal(promoted.added, false);
    assert.equal(promoted.reason, 'exists');
    assert.equal(promoted.madeDefault, true);
    assert.equal(getSources().length, count);
    assert.equal(getSources()[0].id, first.source.id);
});

test('an API provider saved with audio forced off gets it turned on once, then keeps the person\u2019s choice', () => {
    localStorage.setItem(SOURCES_STORAGE_KEY, JSON.stringify([
        { id: 'a', name: 'A', urlTemplate: 'https://a.test/?q=%s', isApi: true, forTab: true, forAudio: false, tabWords: '', audioWords: '' },
    ]));
    assert.equal(getSources().find((s) => s.id === 'a').forAudio, true);
    const all = getSources();
    all.find((s) => s.id === 'a').forAudio = false;
    localStorage.setItem(SOURCES_STORAGE_KEY, JSON.stringify(all));
    assert.equal(getSources().find((s) => s.id === 'a').forAudio, false);
});
