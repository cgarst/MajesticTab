// Run with: node --test tests/audioSync/serviceAudio.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
};
globalThis.window = Object.assign(new EventTarget(), {});

const { findAudioService, findAudioServices, copyVideoMap } = await import('../../src/audioSync/serviceAudio.js');
const { saveRecord, loadRecord } = await import('../../src/audioSync/syncStore.js');

const api = (id, extra = {}) => ({ id, name: id, urlTemplate: `http://${id}.test/api/v1/search?q=%s`, ...extra });
const builtIn = { id: 'duckduckgo', name: 'DuckDuckGo', urlTemplate: 'https://duckduckgo.com/?q=%s', isSeed: true };

test('API providers that take audio are services, the picked one first, only where one can be reached', async () => {
    const sources = [builtIn, api('a'), api('b', { audioDefaultAt: 5 }), api('off', { forAudio: false })];
    assert.equal(await findAudioService(sources), null, 'a plain browser reaches none');
    window.__MT_REMOTE__ = { providerStep: async () => ({ status: 'missing' }) };
    assert.deepEqual((await findAudioServices(sources)).map((s) => s.id), ['b', 'a']);
    assert.equal(await findAudioService([builtIn]), null);
    delete window.__MT_REMOTE__;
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
