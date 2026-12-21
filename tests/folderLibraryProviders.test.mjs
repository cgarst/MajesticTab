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
    assert.deepEqual((await fileDoc(s)).sources.map((x) => x.id).sort(), ['mine']);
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

test('the file lists custom providers only; a built-in default travels as a pick and keeps its details', async () => {
    const s = await store();
    const seed = { id: 'google', name: 'Google', urlTemplate: 'https://g/?q=%s', isSeed: true };
    await mergeProvidersWithFolder(s, device([{ ...seed, defaultAt: 900 }, mine]));
    const raw = JSON.parse(dec.decode(await s.read(PROVIDERS_PATH)));
    assert.deepEqual(raw.sources.map((x) => x.id), ['mine']);
    assert.deepEqual(raw.defaults, { tab: { id: 'google', at: 900 } });
    const other = device([seed]);
    await mergeProvidersWithFolder(s, other);
    assert.deepEqual(other.d.sources[0], { ...seed, defaultAt: 900 });
});

test('built-ins written out by an earlier version are dropped from the file and never overwrite the device’s', async () => {
    const s = await store();
    const old = [{ id: 'google', name: 'Old', urlTemplate: 'https://old/?q=%s', isSeed: true, updatedAt: 999 }, mine];
    await s.write(PROVIDERS_PATH, enc.encode(JSON.stringify({ format: 'majestictab_search_providers', version: 1, sources: old, deleted: {} })));
    const d = device([...seeds]);
    await mergeProvidersWithFolder(s, d);
    assert.equal(d.d.sources.find((x) => x.id === 'google').name, 'Google');
    assert.deepEqual(JSON.parse(dec.decode(await s.read(PROVIDERS_PATH))).sources.map((x) => x.id), ['mine']);
});
