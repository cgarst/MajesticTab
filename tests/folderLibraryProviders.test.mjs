// Run with: node --test tests/folderLibraryProviders.test.mjs
// The search providers file in the library folder (`_library/settings/search-providers.json`) merged with this device's list, both ways.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { mergeProvidersWithFolder } from '../src/folderLibraryProviders.js';
import { PROVIDERS_PATH, parseProviders } from '../src/storage/librarySettings.js';

const dec = new TextDecoder(), enc = new TextEncoder();
const seeds = [{ id: 'duckduckgo', name: 'DuckDuckGo', isSeed: true }, { id: 'google', name: 'Google', isSeed: true }];
const mine = { id: 'mine', name: 'My provider', urlTemplate: 'example.org/?q=%s', updatedAt: 100 };

async function store() { const s = createIndexedDbStore(createFakeIndexedDb()); await s.open({ create: true }); return s; }
function device(sources, deleted = {}) {
    const d = { sources, deleted, sets: 0 };
    return { d, get: () => ({ sources: d.sources, deleted: d.deleted }), set: (v) => { d.sources = v.sources; d.deleted = v.deleted; d.sets++; } };
}
const fileDoc = async (s) => parseProviders(dec.decode(await s.read(PROVIDERS_PATH))).doc;

test('a device with only the built-ins gets the custom providers from the folder', async () => {
    const s = await store();
    const a = device([...seeds, mine]);
    assert.deepEqual(await mergeProvidersWithFolder(s, a), { wroteFile: true, changedDevice: false });   // file seeded from the first device
    const b = device([...seeds]);
    const out = await mergeProvidersWithFolder(s, b);
    assert.equal(out.changedDevice, true);
    assert.deepEqual(b.d.sources.map((x) => x.id), ['duckduckgo', 'google', 'mine']);
    assert.equal(out.wroteFile, false);   // nothing new for the file
    assert.deepEqual(await mergeProvidersWithFolder(s, b), { wroteFile: false, changedDevice: false });   // settled
});

test('an edit and a deletion on this device reach the file; a newer edit in the file wins', async () => {
    const s = await store();
    await mergeProvidersWithFolder(s, device([...seeds, mine, { id: 'gone', name: 'Gone', updatedAt: 50 }]));
    await mergeProvidersWithFolder(s, device([...seeds, mine], { gone: 200 }));
    assert.deepEqual((await fileDoc(s)).sources.map((x) => x.id).sort(), ['duckduckgo', 'google', 'mine']);
    const st = await s.stat(PROVIDERS_PATH);
    const doc = await fileDoc(s);
    doc.sources = doc.sources.map((x) => (x.id === 'mine' ? { ...x, name: 'Renamed elsewhere', updatedAt: 300 } : x));
    await s.write(PROVIDERS_PATH, enc.encode(JSON.stringify(doc)), { ifVersion: st.version });
    const c = device([...seeds, mine]);
    await mergeProvidersWithFolder(s, c);
    assert.equal(c.d.sources.find((x) => x.id === 'mine').name, 'Renamed elsewhere');
});

test('the default picked on another device comes first here', async () => {
    const s = await store();
    await mergeProvidersWithFolder(s, device([{ ...mine, defaultAt: 500 }, ...seeds]));
    const b = device([...seeds]);
    await mergeProvidersWithFolder(s, b);
    assert.equal(b.d.sources[0].id, 'mine');
});

test('a file this version cannot read is left alone', async () => {
    const s = await store();
    await s.write(PROVIDERS_PATH, enc.encode('{"format":"majestictab_search_providers","version":2,"sources":[]}'));
    const b = device([...seeds, mine]);
    assert.deepEqual(await mergeProvidersWithFolder(s, b), { skipped: ['newer-version'] });
    assert.equal(b.d.sets, 0);
    assert.match(dec.decode(await s.read(PROVIDERS_PATH)), /"version":2/);
});

test('repairing a stale built-in seed url in getSources settles the folder merge instead of looping', async () => {
    const lsStore = {};
    const ls = {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null),
        setItem: (k, v) => { lsStore[k] = String(v); },
        removeItem: (k) => { delete lsStore[k]; },
    };
    const prevLs = globalThis.localStorage;
    globalThis.localStorage = ls;
    try {
        const { getSources, DEFAULT_SOURCES } = await import('../src/webSearch.js');
        const { deviceProviders } = await import('../src/folderLibraryProviders.js');
        const s = await store();
        // Seed the folder file with an old built-in URL template and no updatedAt
        const stale = DEFAULT_SOURCES.map((d) => ({ ...d, urlTemplate: 'https://duckduckgo.com/?q=$s+old', defaultUrl: 'https://duckduckgo.com/?q=$s+old' }));
        await s.write(PROVIDERS_PATH, enc.encode(JSON.stringify({ format: 'majestictab_search_providers', version: 1, sources: stale, deleted: {} })));
        getSources();
        const dev = deviceProviders(ls);
        // Folder merge pulls the stale file entry into localStorage once
        const first = await mergeProvidersWithFolder(s, dev);
        assert.equal(first.changedDevice, true);
        // getSources repairs the built-in back to code's URL and stamps updatedAt
        const repaired = getSources();
        assert.equal(repaired[0].urlTemplate, DEFAULT_SOURCES[0].urlTemplate);
        assert.ok(repaired[0].updatedAt > 0);
        // Next folder merge pushes the repaired seed to the file and settles
        const second = await mergeProvidersWithFolder(s, dev);
        assert.deepEqual(second, { wroteFile: true, changedDevice: false });
        assert.deepEqual(await mergeProvidersWithFolder(s, dev), { wroteFile: false, changedDevice: false });
    } finally {
        globalThis.localStorage = prevLs;
    }
});
