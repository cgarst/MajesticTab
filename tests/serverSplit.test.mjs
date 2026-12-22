// Stems split by a server container, added to the library by a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addResult } from '../src/bulkStems/serverSplit.js';

const result = {
    job: 'a1', id: 'Artist/Song', mixAudioId: 'mix', name: 'Song.mp3', frames: 44100, extra: { tabId: null, embedded: false },
    parts: [{ source: 'bass', levelDb: -20, bytes: 3 }, { source: 'drums', levelDb: -22, bytes: 4 }],
};

function deps(recordings) {
    const calls = { saved: [], finished: [], parts: [] };
    return {
        calls,
        remote: { splits: { part: async (job, source, size) => { calls.parts.push([job, source, size]); return new Uint8Array(size); } } },
        getSong: (id) => (id === 'Artist/Song' ? { recordings } : null),
        songKeyOf: () => 'key',
        saveStems: async (songKey, mix, set) => {
            for (const stem of set.stems) await set.encodedPart({ source: stem.name });
            calls.saved.push([songKey, mix.id, set.stems.map((s) => s.name), set.device]);
            return 'saved';
        },
        finishSplit: async (songKey, mix, done) => { calls.finished.push([songKey, done]); },
    };
}

test('a finished set is written with the app\'s own writer, each part fetched at its size', async () => {
    const d = deps([{ id: 'mix', role: 'original' }]);
    assert.equal(await addResult(result, d.remote, d), true);
    assert.deepEqual(d.calls.saved, [['key', 'mix', ['bass', 'drums'], 'server']]);
    assert.deepEqual(d.calls.parts, [['a1', 'bass', 3], ['a1', 'drums', 4]]);
    assert.deepEqual(d.calls.finished, [['key', 'saved']]);
});

test('a song that has stems by now is left as it is, and the set counts as dealt with', async () => {
    const d = deps([{ id: 'mix', role: 'original' }, { id: 's', stemGroup: {} }]);
    assert.equal(await addResult(result, d.remote, d), true);
    assert.deepEqual(d.calls.saved, []);
});

test('a song this browser does not have yet is left for later', async () => {
    const d = deps([]);
    assert.equal(await addResult({ ...result, id: 'Other/Song' }, d.remote, d), false);
});
