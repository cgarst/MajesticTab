// Run with: node --test tests/folderLibraryDeviceSync.test.mjs
// What a folder library sync carries besides songs (decided 2026-11-28): the search providers in `_library/settings/search-providers.json`
// (merged with the existing rule, deletions kept, seeded once from the device's list and the old layout's profile.json, which is never written)
// and SoundFonts in `_library/soundfonts/` (into the folder from a device, into each device's list, online-only unless selected, removals both
// ways, copied in the cloud from the old layout's soundfonts/). Two devices share one in-memory cloud; each has its own fake stores.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolderLibrary } from '../src/folderLibrary.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
const KEEP_ALWAYS_BYTES = 64 << 10;   // a size the old small-file rule kept; any size can stay in the cloud now
import { PROVIDERS_PATH } from '../src/storage/librarySettings.js';
import { runTreeSync, emptyBaseline } from '../src/storage/treeSync.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const LOC = 'test|cloud';
const noPack = async () => { throw new Error('no pack in this test'); };
const font = (fill, n = KEEP_ALWAYS_BYTES + 4000) => { const b = new Uint8Array(n); b.fill(fill.charCodeAt(0)); b.set(enc.encode('RIFF'), 0); b.set(enc.encode('sfbk'), 8); return b; };
const OLD_PROFILE = JSON.stringify({ format: 'majestictab_profile', version: 1, settings: { majestictab_tab_sources: JSON.stringify([{ id: 'old', name: 'From the old library', url: 'https://example.invalid/?q=%s', updatedAt: 5 }]) }, soundFonts: [] });

/** One device: its own library store, cache, and fake device stores (providers, SoundFonts, selection, the known-fonts set). */
async function device(remote, { providers = [], deleted = {}, fonts = [], selected = [], hybrid = true } = {}) {
    const local = createMemoryStore(); await local.open({ create: true });
    const state = { providers: { sources: providers, deleted }, fonts: new Map(fonts.map((f) => [f.id, f])), selected, known: new Set() };
    const deps = {
        getProviders: () => structuredClone(state.providers),
        setProviders: (p) => { state.providers = structuredClone(p); },
        listFonts: async () => [...state.fonts.values()].map(({ data, ...m }) => m),
        fontData: async (id) => state.fonts.get(id)?.data || null,
        putFont: async (r) => { state.fonts.set(r.id, { ...r, ...(r.data ? { inCloud: undefined } : {}) }); },
        deleteFont: async (id) => { state.fonts.delete(id); },
        selectedFontIds: () => state.selected,
        known: { get: () => new Set(state.known), set: (s) => { state.known = new Set(s); } },
    };
    const ls = new Map([['majestictab_sync_hybrid', hybrid ? '1' : '0']]);
    const lib = createFolderLibrary({ storage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null) }, ...createFakeIndexedDb(), readPack: noPack, createStore: async () => local, hashFile: async (p) => `h:${p}`, openRemote: async () => ({ remote, location: LOC }), deviceSync: { deps } });
    await lib.refresh();
    return { lib, local, state, sync: () => lib.syncTree(remote, { location: LOC, confirmed: true, history: null }) };
}
const cloud = async () => { const r = createMemoryStore(); await r.open({ create: true }); return r; };
const ids = (list) => list.map((s) => s.id).sort();

test('search providers: seeded from this device and the old layout\'s profile.json (never written), merged across devices, a deletion reaches the other device', async () => {
    const remote = await cloud();
    await remote.write('profile.json', enc.encode(OLD_PROFILE));
    const profileBefore = await remote.stat('profile.json');
    const A = await device(remote, { providers: [{ id: 'a1', name: 'Mine on A', url: 'https://example.invalid/a?q=%s', updatedAt: 10 }] });
    await A.sync();
    const file = JSON.parse(dec.decode(await remote.read(PROVIDERS_PATH)));
    assert.deepEqual(ids(file.sources), ['a1', 'old'], 'seeded from the device and the old layout');
    const B = await device(remote, { providers: [{ id: 'b1', name: 'Mine on B', url: 'https://example.invalid/b?q=%s', updatedAt: 20 }] });
    await B.sync();
    assert.deepEqual(ids(B.state.providers.sources), ['a1', 'b1', 'old'], 'B has everything');
    await A.sync();
    assert.deepEqual(ids(A.state.providers.sources), ['a1', 'b1', 'old'], 'A gets B\'s');
    // A removes the old-library provider: a deletion marker newer than the entry
    A.state.providers = { sources: A.state.providers.sources.filter((s) => s.id !== 'old'), deleted: { old: 100 } };
    await A.sync();
    await B.sync();
    assert.deepEqual(ids(B.state.providers.sources), ['a1', 'b1'], 'the deletion reached B');
    assert.equal(B.state.providers.deleted.old, 100);
    assert.equal((await remote.stat('profile.json')).version, profileBefore.version, 'the old layout\'s profile.json was never written');
    assert.equal(await A.local.stat('profile.json'), null, 'and never taken into the library');
});

test('SoundFonts: a font on A goes into the folder; B lists it as in the cloud (online-only); selecting it brings it down; a removal on B reaches A', async () => {
    const remote = await cloud();
    const A = await device(remote, { fonts: [{ id: 'sf_piano', name: 'Piano.sf2', size: KEEP_ALWAYS_BYTES + 4000, addedAt: 1, data: font('p').buffer }] });
    await A.sync();
    assert.ok(await remote.stat('_library/soundfonts/sf_piano.sf2'));
    assert.equal(JSON.parse(dec.decode(await remote.read('_library/soundfonts/sf_piano.json'))).name, 'Piano.sf2');
    const B = await device(remote, { hybrid: true });
    await B.sync();
    const listed = B.state.fonts.get('sf_piano');
    assert.ok(listed, 'B lists the font');
    assert.equal(listed.inCloud, true, 'kept in the cloud: not selected on B');
    assert.equal(listed.data, null);
    assert.equal(await B.local.stat('_library/soundfonts/sf_piano.sf2'), null);
    B.state.selected = ['sf_piano'];
    await B.sync();
    assert.ok(B.state.fonts.get('sf_piano').data, 'selected: its bytes came down at the next sync');
    assert.ok(!B.state.fonts.get('sf_piano').inCloud);
    // B removes the font: the folder and then A lose it
    B.state.fonts.delete('sf_piano');
    await B.sync();
    assert.equal(await remote.stat('_library/soundfonts/sf_piano.json'), null);
    assert.equal(await remote.stat('_library/soundfonts/sf_piano.sf2'), null);
    await A.sync();
    assert.equal(A.state.fonts.has('sf_piano'), false, 'removed on A too');
});

test('SoundFonts: with "Keep all files on device" on, a font comes down whole; a font only in the cloud never makes a deletion', async () => {
    const remote = await cloud();
    const A = await device(remote, { fonts: [{ id: 'sf_x', name: 'X.sf3', size: KEEP_ALWAYS_BYTES + 4000, addedAt: 1, data: font('x').buffer }] });
    await A.sync();
    const B = await device(remote, { hybrid: false });
    await B.sync();
    assert.ok(B.state.fonts.get('sf_x').data, 'whole');
    const C = await device(remote, { hybrid: true });
    for (let i = 0; i < 3; i++) { const out = await C.sync(); assert.equal(out.plan.items.filter((x) => x.action === 'delete-remote').length, 0); }
    assert.ok(await remote.stat('_library/soundfonts/sf_x.sf3'));
});

test('SoundFonts: selecting a font kept in the cloud brings it down at once (no sync needed)', async () => {
    const { fetchSelectedFonts } = await import('../src/folderLibraryDeviceSync.js');
    const remote = await cloud();
    const A = await device(remote, { fonts: [{ id: 'sf_g', name: 'Guitar.sf2', size: KEEP_ALWAYS_BYTES + 4000, addedAt: 1, data: font('g').buffer }] });
    await A.sync();
    const B = await device(remote, { hybrid: true });
    await B.sync();
    assert.equal(B.state.fonts.get('sf_g').inCloud, true);
    B.state.selected = ['sf_g'];
    const deps = { listFonts: async () => [...B.state.fonts.values()].map(({ data, ...m }) => m), selectedFontIds: () => B.state.selected, putFont: async (r) => { B.state.fonts.set(r.id, r); } };
    assert.deepEqual(await fetchSelectedFonts({ lib: B.lib, deps }), ['sf_g']);
    assert.equal(new Uint8Array(B.state.fonts.get('sf_g').data).length, KEEP_ALWAYS_BYTES + 4000);
    assert.ok(await B.local.stat('_library/soundfonts/sf_g.sf2'), 'now on the device, so a sync keeps it');
});

test('search providers: the default syncs, the newest pick wins, and a sync never resets it', async () => {
    const remote = await cloud();
    const p = (id, extra = {}) => ({ id, name: id, isSeed: !id.startsWith('source_'), ...extra });
    const order = (d) => d.state.providers.sources.map((s) => s.id);
    const A = await device(remote, { providers: [p('google', { defaultAt: 10 }), p('duckduckgo')] });
    const B = await device(remote, { providers: [p('duckduckgo'), p('google')] });
    await A.sync();
    await B.sync();
    assert.deepEqual(order(B), ['google', 'duckduckgo'], 'B takes A\'s default');
    // B picks a provider of its own while A edits it: both are kept
    B.state.providers.sources = [p('source_1', { updatedAt: 20, defaultAt: 30 }), p('google', { defaultAt: 10 }), p('duckduckgo')];
    await B.sync();
    await A.sync();
    assert.deepEqual(order(A), ['source_1', 'google', 'duckduckgo'], 'the newer pick wins on A');
    A.state.providers.sources[0] = { ...A.state.providers.sources[0], name: 'Renamed', updatedAt: 40 };
    B.state.providers.sources = [B.state.providers.sources.find((s) => s.id === 'duckduckgo'), ...B.state.providers.sources.filter((s) => s.id !== 'duckduckgo')];
    B.state.providers.sources[0].defaultAt = 50;
    await B.sync();
    await A.sync();
    assert.equal(order(A)[0], 'duckduckgo');
    assert.equal(A.state.providers.sources.find((s) => s.id === 'source_1').name, 'Renamed');
});
