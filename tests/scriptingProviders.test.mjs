// node --test tests/scriptingProviders.test.mjs (Node 23.6 or newer, which runs TypeScript)
// The Scripting version's providers.ts against the cases of web-core/src/provider_api.rs's tests, with stand-ins for Scripting's APIs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { registerHooks } from 'node:module';

const data = (b) => ({ size: b.length, toRawString: () => b.toString('utf8'), toBase64String: () => b.toString('base64') });
globalThis.Data = { fromRawString: (s) => data(Buffer.from(s)) };
// Node's fetch, redirects followed one at a time through handleRedirect as Scripting does
globalThis.__fetch = async (url, init) => {
    let headers = { ...init.headers };
    for (;;) {
        const r = await fetch(url, { headers, redirect: 'manual' });
        if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
            url = new URL(r.headers.get('location'), url).href;
            headers = (await init.handleRedirect({ url, headers })).headers;
            continue;
        }
        r.data = async () => data(Buffer.from(await r.arrayBuffer()));
        return r;
    }
};
registerHooks({
    resolve: (specifier, context, next) => specifier === 'scripting'
        ? { url: 'data:text/javascript,export const fetch = (...a) => globalThis.__fetch(...a)', shortCircuit: true }
        : next(specifier, context),
});
const p = await import('../build/scripting/app/providers.ts');

const provider = (urlTemplate) => ({ urlTemplate, username: 'me', password: 'pässword' });
const serve = async (answer) => {
    const server = http.createServer(answer);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, port: server.address().port };
};

test('a provider is told apart by its search address', () => {
    assert.equal(p.apiBase('http://h.test/api/v1/search?q=%s').href, 'http://h.test/');
    assert.equal(p.apiBase('h.test/sub/api/v1/search?q=%s&type=video').href, 'https://h.test/sub');
    assert.equal(p.apiBase('http://h.test/search?q=%s'), null);
    assert.equal(p.apiBase('http://h.test/api/v1/search?q=fixed'), null);
});

test('what is asked stays under the provider', () => {
    const base = p.apiBase('http://h.test/api/v1/search?q=%s');
    const asked = (input, audio) => p.target(base, input, audio).href;
    assert.equal(asked('A B', false), 'http://h.test/api/v1/search?q=A+B&type=tab');
    assert.equal(asked('http://h.test/api/v1/search?q=A+B', true), 'http://h.test/api/v1/search?q=A+B&type=video');
    assert.equal(asked('https://youtu.be/abcdefghijk', true), 'http://h.test/api/v1/videos/abcdefghijk?local=true');
    assert.ok(asked('http://other.test/api/v1/tabs/1', false).startsWith('http://h.test/api/v1/search?q=http'));
});

test('a video title gives song and artist', () => {
    assert.deepEqual(p.videoNames('Band - Song (Official Video)', 'BandVEVO'), ['Song', 'Band']);
    assert.deepEqual(p.videoNames('Song – Band [HD]', 'Band - Topic'), ['Song', 'Band']);
    assert.deepEqual(p.videoNames('Song (Live)', 'Someone'), ['Song (Live)', 'Someone']);
});

test('the stream and tab file taken', () => {
    const aac = 'audio/mp4; codecs="mp4a.40.2"';
    assert.equal(p.pickStream([{ url: '/opus', type: 'audio/webm; codecs="opus"', bitrate: '900' }, { url: '/drc?xtags=drc%3D1', type: aac, bitrate: '500' },
        { url: '/low', type: aac, bitrate: '48' }, { url: '/high', type: aac, bitrate: '128' }]).url, '/high');
    assert.equal(p.pickStream([{ url: '/m4a', type: 'audio/m4a; codecs="mp4a.40.2"' }]).url, '/m4a');
    assert.equal(p.pickTab([{ url: '/x', container: 'zip' }, { url: '/y', container: 'GP5' }, { url: '/z', container: 'pdf' }]).url, '/y');
});

test('a check says what a server offers', async () => {
    const { server, port } = await serve((q, res) => {
        if (q.url.startsWith('/videos-only/api/v1/search')) res.end('[{"type":"video","videoId":"abcdefghijk","title":"Song"}]');
        else if (q.url.startsWith('/locked/')) { res.statusCode = 401; res.end('{}'); } else res.end('<html></html>');
    });
    const check = (folder) => p.probe(provider(`http://127.0.0.1:${port}${folder}/api/v1/search?q=%s`));
    assert.deepEqual(await check('/videos-only'), { access: 'ok', tabs: false, audio: true });
    assert.equal((await check('/locked')).access, 'login');
    assert.equal((await check('/website')).access, 'none');
    server.close();
});

test('a tab is searched, waited for and downloaded; the login stays with the provider', async () => {
    const seen = [], elsewhere = [];
    const other = await serve((q, res) => { elsewhere.push(q.headers.authorization); res.end('data'); });
    const { server, port } = await serve((q, res) => {
        seen.push(q.headers.authorization);
        if (q.url === '/api/v1/search?q=Band+Song&type=tab') res.end('[{"type":"video","videoId":"abcdefghijk","title":"Song"},{"type":"tab","tabId":"7","title":"Song","author":"Band"}]');
        else if (q.url === '/api/v1/tabs/7') res.writeHead(202, { 'Retry-After': '1', Location: '/api/v1/tabs/7?job=a' }).end('{"progress":0.5,"label":"Making it"}');
        else if (q.url === '/api/v1/tabs/7?job=a') res.end('{"title":"Song","author":"Band","formats":[{"url":"/files/7.gp5","container":"gp5","clen":"4"}]}');
        else if (q.url === '/files/7.gp5') res.writeHead(302, { Location: `http://127.0.0.1:${other.port}/file` }).end();
        else res.writeHead(404).end('{}');
    });
    const who = provider(`http://127.0.0.1:${port}/api/v1/search?q=%s`);
    const found = await p.step(who, 'Band Song', false);
    assert.equal(found.matches.length, 1);
    const waiting = await p.step(who, found.matches[0].address, false);
    assert.deepEqual([waiting.status, waiting.progress, waiting.retryAfter], ['pending', 0.5, 1]);
    const file = await p.step(who, waiting.address, false);
    assert.equal(file.sourceUrl, found.matches[0].address);
    assert.deepEqual([file.data.toRawString(), file.filename], ['data', 'Band - Song.gp5']);
    const expected = 'Basic ' + Buffer.from('me:pässword').toString('base64');
    assert.ok(seen.length === 4 && seen.every((a) => a === expected));
    assert.deepEqual(elsewhere, [undefined]);
    server.close(); other.server.close();
});

test('an unreachable provider stops a run', async () => {
    await assert.rejects(p.step(provider('http://127.0.0.1:1/api/v1/search?q=%s'), 'x', false), (e) => e.fatal === true);
});
