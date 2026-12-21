// Run with: node --test tests/providerApi.test.mjs
// The page's side of an API provider. The protocol itself is tested in Rust (provider_api.rs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { isApiTemplate, askProvider, resolveProvider } from '../src/urlImport/providerApi.js';

const source = { id: 's', name: 'Mine' };
const script = (...answers) => {
    const asked = [];
    return { asked, step: async (_, input) => { asked.push(input); return answers.shift(); }, wait: async () => {} };
};

test('an API provider is told by its search address', () => {
    assert.ok(isApiTemplate('http://host.test/api/v1/search?q=%s'));
    assert.ok(isApiTemplate('host.test/sub/api/v1/search?q=%s&type=video'));
    assert.ok(!isApiTemplate('http://host.test/search?q=%s'));
    assert.ok(!isApiTemplate('http://host.test/api/v1/search?q=fixed'));
    assert.ok(!isApiTemplate(''));
});

test('matches give the address of each, and nothing gives null', async () => {
    const run = script({ status: 'matches', query: 'x', matches: [{ label: 'One', detail: 'Band', value: '1', address: 'http://h/api/v1/tabs/1' }] });
    const { choose } = await askProvider(source, 'x', run);
    assert.equal(choose.addressFor('1'), 'http://h/api/v1/tabs/1');
    assert.equal(await askProvider(source, 'x', script({ status: 'missing' })), null);
});

test('it asks the given address until the file is ready, and the bar never goes back', async () => {
    const run = script(
        { status: 'pending', progress: 0.6, label: 'Making', retryAfter: 1, address: 'http://h/next' },
        { status: 'pending', progress: 0.2, label: '', retryAfter: 1, address: 'http://h/next' },
        { status: 'file', bytes: new Uint8Array([1, 2]), filename: 'a.gp5', mime: '', sourceUrl: 'http://h/api/v1/tabs/1' }
    );
    const seen = [];
    const found = await askProvider(source, 'first', { ...run, onProgress: (u) => seen.push(u.fraction) });
    assert.deepEqual(run.asked, ['first', 'http://h/next', 'http://h/next']);
    assert.deepEqual([found.file.name, found.file.size, found.sourceUrl], ['a.gp5', 2, 'http://h/api/v1/tabs/1']);
    assert.deepEqual(seen.slice(-2), [0.6, 0.6]);
});

test('cancel stops the asking', async () => {
    const controller = new AbortController();
    const run = script({ status: 'pending', progress: null, label: '', retryAfter: 1, address: 'x' });
    await assert.rejects(askProvider(source, 'x', { ...run, signal: controller.signal, wait: async () => controller.abort() }), /Cancelled/);
});

test('a server address becomes its API search address, and a website stays as typed', async () => {
    const says = (found) => async () => found;
    const ok = says({ access: 'ok', tabs: true, audio: true });
    assert.deepEqual(await resolveProvider({ address: 'host.test' }, ok), { urlTemplate: 'https://host.test/api/v1/search?q=%s', api: true });
    assert.equal((await resolveProvider({ address: 'localhost:8080/sub/' }, ok)).urlTemplate, 'http://localhost:8080/sub/api/v1/search?q=%s');
    assert.deepEqual(await resolveProvider({ address: 'site.test/find?q=%s' }, ok), { urlTemplate: 'https://site.test/find?q=%s', api: false });
    assert.deepEqual(await resolveProvider({ address: 'site.test/page' }, says({ access: 'none' })), { urlTemplate: 'https://site.test/page', api: false });
});

test('a check asks for a login, turns a missing search off and keeps an offline server', async () => {
    const says = (found) => async () => found;
    assert.ok((await resolveProvider({ address: 'h.test' }, says({ access: 'login' }))).needsLogin);
    assert.equal((await resolveProvider({ address: 'h.test' }, says({ access: 'ok', tabs: false, audio: true }))).forTab, false);
    const offline = await resolveProvider({ address: 'h.test' }, says({ access: 'unreachable' }));
    assert.ok(offline.api && offline.warning);
    assert.ok((await resolveProvider({ address: 'h.test/api/v1/search?q=%s' }, says({ access: 'none' }))).error);
});
