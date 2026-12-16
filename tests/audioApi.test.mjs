import test from 'node:test';
import assert from 'node:assert/strict';
import { audioApiBase, audioApiAddress, isAudioApiAddress, detectAudioApi, matchOf, pickStream, probeAudioApi } from '../src/urlImport/audioApi.js';
import { supportsKind } from '../src/webSearch.js';

const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const stream = (over = {}) => ({ type: 'audio/mp4; codecs="mp4a.40.2"', url: '/videoplayback?itag=140', bitrate: '130000', clen: '4', ...over });
const video = { title: 'Band - Song (Official Video)', author: 'Band - Topic', adaptiveFormats: [stream()] };
const VIDEO = 'http://host.test/api/v1/videos/abcdefghijk?local=true';

test('a provider is told by its search address', () => {
    assert.equal(audioApiBase('http://host.test/api/v1/search?q=%s'), 'http://host.test');
    assert.equal(audioApiBase('http://host.test/sub/api/v1/search?q=%s&type=video'), 'http://host.test/sub');
    assert.equal(audioApiBase('http://host.test/'), null);
    assert.equal(audioApiBase('host.test/api/v1/search?q=%s'), 'https://host.test');
    assert.equal(audioApiBase('http://host.test/search?q=%s'), null);
});

test('search text and video links make their addresses', () => {
    assert.equal(audioApiAddress('http://host.test', 'https://youtu.be/abcdefghijk'), VIDEO);
    assert.ok(isAudioApiAddress(VIDEO));
    assert.ok(isAudioApiAddress(audioApiAddress('http://host.test', 'a song')));
    assert.ok(!isAudioApiAddress('http://host.test/get?url=x'));
});

test('detection goes by what the search answers', async () => {
    assert.ok(await detectAudioApi('http://host.test', async () => json([{ videoId: 'abcdefghijk', title: 't' }])));
    assert.ok(!await detectAudioApi('http://host.test', async () => json({ items: [] })));
    assert.ok(!await detectAudioApi('http://host.test', async () => json(null, 404)));
});

test('a match reads the song and artist from the video', () => {
    assert.deepEqual(matchOf({ ...video, videoId: 'x' }), { label: 'Song', detail: 'Band', value: 'x' });
    assert.equal(matchOf({ title: 'Song - Band', author: 'Band' }).label, 'Song');
    assert.equal(matchOf({ title: 'Band - Song', author: 'Someone' }).label, 'Band - Song');
});

test('the stream is AAC, uncompressed and in the own language', () => {
    const want = stream();
    assert.equal(pickStream([
        { type: 'audio/webm; codecs="opus"', url: '/a', bitrate: '999999' },
        stream({ url: '/videoplayback?xtags=drc%3D1', bitrate: '999999' }),
        stream({ bitrate: '999999', audioTrack: { audioIsDefault: false } }),
        want
    ]), want);
});

test('a refused stream is asked for again', async () => {
    let downloads = 0;
    const fetchImpl = async (url) => {
        if (url.includes('/api/v1/videos/')) return json(video);
        return ++downloads < 2 ? { ok: false, status: 403 } : { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) };
    };
    const { file } = await probeAudioApi(VIDEO, { fetchImpl, maxBytes: 100, wait: async () => {} });
    assert.equal(downloads, 2);
    assert.equal(file.name, 'Band - Song.m4a');
    assert.equal(file.type, 'audio/mp4');
});

test('a search gives matches to pick from', async () => {
    const { choose } = await probeAudioApi(audioApiAddress('http://host.test', 'song'), { fetchImpl: async () => json([{ ...video, videoId: 'abcdefghijk' }]), maxBytes: 100 });
    assert.equal(choose.addressFor(choose.options[0].value), VIDEO);
});

test('an audio API takes no tab searches', () => {
    assert.ok(!supportsKind({ isApi: true, urlTemplate: 'http://host.test/api/v1/search?q=%s' }, 'tab'));
});
