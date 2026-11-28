// Run with: node --test tests/leftoverMove.test.mjs
// The earlier conversion's root profile.json and soundfonts/<id> move into _library/ (storage/leftoverMove.js): each moved file is checked, and
// only then the leftovers are removed; a font already there is not duplicated; a failed check removes nothing. Through the folder library it
// runs once, on this device's store only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { moveLeftovers } from '../src/storage/leftoverMove.js';
import { PROVIDERS_PATH } from '../src/storage/librarySettings.js';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const enc = new TextEncoder(), dec = new TextDecoder();
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const PROFILE = JSON.stringify({ format: 'majestictab_profile', version: 1, settings: { majestictab_tab_sources: JSON.stringify([{ id: 'p1', name: 'One', url: 'https://example.invalid/?q=%s', updatedAt: 3 }]), majestictab_tab_sources_deleted: JSON.stringify({ gone: 9 }) }, soundFonts: [{ id: 'sf1', name: 'Piano.sf2', size: 4, addedAt: 7 }, { id: 'sf2', name: 'Keys.sf3', size: 3, addedAt: 8 }] });
const paths = async (s) => (await s.list('')).map((e) => e.path).sort();

async function leftovers() {
    const s = await mem();
    await s.write('profile.json', enc.encode(PROFILE));
    await s.write('soundfonts/sf1', new Uint8Array([1, 2, 3, 4]));
    await s.write('soundfonts/sf2', new Uint8Array([5, 6, 7]));
    await s.write('Band/Album/Song/song.json', enc.encode('{}'));
    await s.write('classtab/archive', new Uint8Array([9]));
    return s;
}

test('the leftovers move into _library/ and are removed after the check; nothing else is touched', async () => {
    const s = await leftovers();
    const out = await moveLeftovers(s);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(await paths(s), ['Band/Album/Song/song.json', '_library/settings/search-providers.json', '_library/soundfonts/sf1.json', '_library/soundfonts/sf1.sf2', '_library/soundfonts/sf2.json', '_library/soundfonts/sf2.sf3', 'classtab/archive']);
    const prov = JSON.parse(dec.decode(await s.read(PROVIDERS_PATH)));
    assert.deepEqual(prov.sources.map((x) => x.id), ['p1']);
    assert.equal(prov.deleted.gone, 9);
    assert.equal(JSON.parse(dec.decode(await s.read('_library/soundfonts/sf1.json'))).name, 'Piano.sf2');
    assert.deepEqual([...await s.read('_library/soundfonts/sf2.sf3')], [5, 6, 7]);
    assert.equal((await moveLeftovers(s)).nothing, true, 'a second run finds nothing');
});

test('a font already in _library/soundfonts with the same bytes is not written again; the providers merge with what is there', async () => {
    const s = await leftovers();
    await s.write('_library/soundfonts/sf1.sf2', new Uint8Array([1, 2, 3, 4]));
    await s.write('_library/soundfonts/sf1.json', enc.encode(JSON.stringify({ format: 'majestictab_soundfont', version: 1, id: 'sf1', name: 'Piano.sf2', size: 4, addedAt: 7, file: 'sf1.sf2' })));
    const metaBefore = await s.stat('_library/soundfonts/sf1.sf2');
    await s.write(PROVIDERS_PATH, enc.encode(JSON.stringify({ format: 'majestictab_search_providers', version: 1, sources: [{ id: 'mine', name: 'Mine', url: 'https://example.invalid/m?q=%s', updatedAt: 4 }], deleted: {} })));
    const out = await moveLeftovers(s);
    assert.equal(out.ok, true);
    assert.equal((await s.stat('_library/soundfonts/sf1.sf2')).version, metaBefore.version, 'not written again');
    assert.equal((await s.list('_library/soundfonts/')).filter((e) => e.path.startsWith('_library/soundfonts/sf1')).length, 2, 'no duplicate');
    assert.equal(await s.stat('soundfonts/sf1'), null);
    assert.deepEqual(JSON.parse(dec.decode(await s.read(PROVIDERS_PATH))).sources.map((x) => x.id).sort(), ['mine', 'p1']);
});

test('a failed check removes nothing; a different font under the same id keeps both where they are', async () => {
    const s = await leftovers();
    const broken = Object.assign(Object.create(s), { write: async (p, b, o) => s.write(p, p.endsWith('sf2.sf3') ? new Uint8Array([0]) : b, o) });   // a store that writes other bytes for one file
    const out = await moveLeftovers(broken);
    assert.equal(out.ok, false);
    assert.ok(await s.stat('profile.json') && await s.stat('soundfonts/sf1') && await s.stat('soundfonts/sf2'), 'nothing removed');
    const t = await leftovers();
    await t.write('_library/soundfonts/sf1.sf2', new Uint8Array([9, 9]));
    await t.write('_library/soundfonts/sf1.json', enc.encode(JSON.stringify({ format: 'majestictab_soundfont', version: 1, id: 'sf1', name: 'Piano.sf2', size: 2, addedAt: 7, file: 'sf1.sf2' })));
    const out2 = await moveLeftovers(t);
    assert.equal(out2.ok, false);
    assert.ok(await t.stat('soundfonts/sf1') && await t.stat('profile.json'), 'kept: nothing removed');
});

test('the folder library runs it once, on its own store, at the first read', async () => {
    const s = await leftovers();
    const fake = createFakeIndexedDb();
    const make = () => createFolderLibrary({ storage: { getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY ? '1' : null) }, ...fake, readPack: async () => { throw new Error('no pack'); }, createStore: async () => s, hashFile: async (p) => `h:${p}`, deviceSync: null });
    await make().refresh();
    assert.equal(await s.stat('profile.json'), null);
    assert.ok(await s.stat(PROVIDERS_PATH));
    // once: a root profile.json that appears later (someone copied one in) is not moved again on this device
    await s.write('profile.json', enc.encode(PROFILE));
    await make().refresh();
    assert.ok(await s.stat('profile.json'), 'the done flag holds');
});
