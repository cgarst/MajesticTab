// Run with: node --test tests/audioSync/serviceAudio.test.mjs
// A stand-in service: it has audio only because its own descriptions say so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clearSpecCache } from '../../src/urlImport/openApiDiscovery.js';

const store = new Map();
globalThis.localStorage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
};
globalThis.window = Object.assign(new EventTarget(), {});

const HOST = 'http://svc.test:8080';
const LINK = '</openapi.json>; rel="service-desc", </opensearch.xml>; rel="search"';
const job = { statusLink: 'status', resultLink: 'file', state: '/status', states: { pending: ['queued'], running: ['running'], done: ['done'], failed: ['failed'] } };
const links = { status: { operationId: 'getJob', parameters: { id: '$response.body#/id' } }, file: { operationId: 'getFile', parameters: { id: '$response.body#/id' } } };
const id = { name: 'id', in: 'query', required: true };
const spec = {
    openapi: '3.1.0',
    info: { title: 'Audio service', version: '1' },
    security: [{ key: [] }],
    components: { securitySchemes: { key: { type: 'apiKey', in: 'query', name: 'token' } } },
    paths: {
        '/api/audio': { get: {
            'x-async-job': job,
            parameters: [{ name: 'q', in: 'query', required: true }],
            responses: { 202: { links }, 409: { 'x-choices': { items: '/matches', label: '/title', value: '/url', detail: '/detail', parameter: 'q' } } }
        } },
        '/api/job': { get: { operationId: 'getJob', parameters: [id], responses: {} } },
        '/api/file': { get: { operationId: 'getFile', parameters: [id], responses: {} } }
    }
};
const search = (audio) => `<OpenSearchDescription>${audio ? `<Url type="audio/mp4" template="${HOST}/api/audio?q={searchTerms}"/>` : ''}</OpenSearchDescription>`;

const respond = (body, { status = 200, type = 'application/json', link = LINK, disposition = null } = {}) => ({
    ok: status < 400, status, body: { cancel: async () => {} },
    headers: { get: (n) => ({ link, 'content-type': type, 'content-disposition': disposition }[n.toLowerCase()] ?? null) },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(String(body)).buffer
});

let calls;
function serve({ audio = true, answer = () => respond('', { status: 404 }) } = {}) {
    calls = [];
    store.clear();
    clearSpecCache();
    globalThis.fetch = async (url) => {
        const text = String(url);
        calls.push(text);
        const { pathname } = new URL(text);
        if (pathname === '/api/') return respond('', { status: 404, link: '' });
        if (pathname === '/') return respond('', { status: 401, type: 'text/plain' });
        if (pathname === '/openapi.json') return respond(spec);
        if (pathname === '/opensearch.xml') return respond(search(audio), { type: 'application/xml' });
        return answer(new URL(text));
    };
}

const { findAudioService, requestAudio, copyVideoMap } = await import('../../src/audioSync/serviceAudio.js');
const { saveRecord, loadRecord } = await import('../../src/audioSync/syncStore.js');
const mine = { id: 'm', name: 'Mine', isApi: true, urlTemplate: `${HOST}/api/get?q=%s&first=1&token=a%26b` };
const builtIn = { id: 'duckduckgo', name: 'DuckDuckGo', urlTemplate: 'https://duckduckgo.com/?q=%s', isSeed: true };

test('a provider whose service lists audio is used, with the token from its entry, and no job is started', async () => {
    serve();
    const service = await findAudioService([builtIn, mine]);
    assert.equal(service.name, 'Mine');
    assert.equal(service.addressFor('A B'), `${HOST}/api/audio?q=A%20B&token=a%26b`);
    assert.equal(service.addressFor('A B', { first: true }), `${HOST}/api/audio?q=A%20B&token=a%26b`, 'without a first parameter in OpenAPI');
    assert.deepEqual(calls.map((u) => new URL(u).pathname), ['/api/', '/', '/openapi.json', '/opensearch.xml']);
    calls.length = 0;
    assert.ok(await findAudioService([mine]));
    assert.equal(calls.length, 0, 'remembered for a day');
});

test('when the service audio operation declares first, addressFor adds first=1 only when asked', async () => {
    const withFirst = structuredClone(spec);
    withFirst.paths['/api/audio'].get.parameters.push({ name: 'first', in: 'query', required: false, schema: { type: 'string', enum: ['1'] } });
    serve();
    globalThis.fetch = async (url) => {
        const text = String(url);
        const { pathname } = new URL(text);
        if (pathname === '/api/') return respond('', { status: 404, link: '' });
        if (pathname === '/') return respond('', { status: 401, type: 'text/plain' });
        if (pathname === '/openapi.json') return respond(withFirst);
        if (pathname === '/opensearch.xml') return respond(search(true), { type: 'application/xml' });
        return respond('', { status: 404 });
    };
    const service = await findAudioService([mine]);
    assert.equal(service.addressFor('A B'), `${HOST}/api/audio?q=A%20B&token=a%26b`);
    assert.equal(service.addressFor('A B', { first: true }), `${HOST}/api/audio?q=A%20B&first=1&token=a%26b`);
});

test('no audio address, or only built-ins, means no service', async () => {
    serve({ audio: false });
    assert.equal(await findAudioService([mine]), null);
    serve();
    assert.equal(await findAudioService([builtIn]), null);
    assert.equal(calls.length, 0);
});

test('a service that cannot be reached is left alone for 10 minutes, and nothing is kept', async (t) => {
    const other = { ...mine, urlTemplate: 'http://down.test/api/get?q=%s' };
    serve();
    let asked = 0;
    globalThis.fetch = async () => { asked++; throw new TypeError('offline'); };
    assert.equal(await findAudioService([other]), null);
    const first = asked;
    assert.equal(await findAudioService([other]), null);
    assert.equal(asked, first, 'not asked again yet');
    assert.equal(store.get('majestictab_source_audio'), undefined);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60 * 1000 });
    await findAudioService([other]);
    assert.ok(asked > first, 'asked again later');
});

test('search text gives matches, each with the address that fetches it', async () => {
    serve({ answer: () => respond({ query: 'x', matches: [{ title: 'One', detail: 'A Band · 7:27', url: 'https://youtu.be/AAAAAAAAAAA' }] }, { status: 409 }) });
    const out = await requestAudio(`${HOST}/api/audio?q=x&token=t`);
    assert.equal(out.matches.length, 1);
    assert.equal(out.matches[0].detail, 'A Band · 7:27');
    const address = new URL(out.matches[0].address);
    assert.equal(address.searchParams.get('q'), 'https://youtu.be/AAAAAAAAAAA');
    assert.equal(address.searchParams.get('token'), 't');
});

test('a link runs the job and gives its file as audio', async () => {
    serve({ answer: (url) => (url.pathname === '/api/file'
        ? respond('bytes', { type: 'application/octet-stream', disposition: 'attachment; filename="One.m4a"' })
        : respond({ id: 'v1', status: 'done' }, { status: url.pathname === '/api/audio' ? 202 : 200 })) });
    const { file } = await requestAudio(`${HOST}/api/audio?q=x&token=t`);
    assert.equal(file.name, 'One.m4a');
    assert.equal(file.type, 'audio/mp4');
});

test('why there is no audio is the service’s own message', async () => {
    serve({ answer: () => respond({ error: 'No video matches "x".' }, { status: 400 }) });
    await assert.rejects(requestAudio(`${HOST}/api/audio?q=x`), /No video matches/);
});

test('the video’s map is copied as it is, once', () => {
    store.clear();
    window.__TAURI__ = {};   // only the app keeps map points (libraryHere.js)
    const points = [{ id: 'a', barIndex: 0, occurrence: 0, pos: 0, timeMs: 1200, source: 'tap' }];
    const file = { kind: 'local', audioId: 'f', name: 'f.m4a', durationMs: 60000, fingerprint: '1' };
    assert.equal(copyVideoMap('song', 'AAAAAAAAAAA', file), false, 'the video has no map');
    saveRecord('song', { kind: 'youtube', videoId: 'AAAAAAAAAAA' }, points, undefined, undefined, 'bar');
    assert.equal(copyVideoMap('song', 'AAAAAAAAAAA', file), true);
    assert.deepEqual(loadRecord('song', file).points.map((p) => p.timeMs), [1200]);
    assert.equal(copyVideoMap('song', 'AAAAAAAAAAA', file), false, 'the file keeps its own');
    delete window.__TAURI__;
});
