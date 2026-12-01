// Run with: node --test tests/folderLibraryOnlineOnly.test.mjs
// Online-only through the folder library itself: a sync with "Keep all files on device" off leaves recordings of songs that are not pinned or in
// a setlist in the cloud; the library still lists them and Manage files does not call them missing; opening one brings it down (offline says
// so); Remove local copies frees only what the cloud holds; a delete the person asks for reaches the cloud; an undo of a download never does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { CLOUD_ONLY, treeBaselineKey } from '../src/storage/treeSync.js';
const KEEP_ALWAYS_BYTES = 64 << 10;   // a size the old small-file rule kept; any size can stay in the cloud now
import { runDownload, undoConversion } from '../src/storage/libraryConversion.js';

const enc = new TextEncoder();
const big = (c) => { const b = new Uint8Array(KEEP_ALWAYS_BYTES + 5000); b.fill(c.charCodeAt(0)); return b; };
const SONG = (extra = {}) => enc.encode(JSON.stringify({ format: 'majestictab_song', version: 1, tabs: {}, ...extra }));
const LOC = 'test|cloud';
const A = 'Band/Album/Alpha', B = 'Band/Album/Beta';
const noPack = async () => { throw new Error('no pack in this test'); };

async function setup({ hybrid = true } = {}) {
    const remote = createMemoryStore(); await remote.open({ create: true });
    for (const [p, b] of [[`${A}/song.json`, SONG()], [`${A}/Alpha.gp`, enc.encode('score a')], [`${A}/alpha.mp3`, big('a')],
        [`${B}/song.json`, SONG({ pinned: true })], [`${B}/Beta.gp`, enc.encode('score b')], [`${B}/beta.mp3`, big('b')]]) await remote.write(p, b, { ifVersion: null });
    const local = createMemoryStore(); await local.open({ create: true });
    const ls = new Map([[FOLDER_LIBRARY_FLAG_KEY, '1'], ['majestictab_sync_hybrid', hybrid ? '1' : '0']]);
    let online = true;
    const lib = createFolderLibrary({
        storage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null) }, ...createFakeIndexedDb(), readPack: noPack,
        createStore: async () => local, hashFile: async (p) => `h:${p}`,
        openRemote: async () => (online ? { remote, location: LOC } : null),
    });
    await lib.refresh();
    return { lib, remote, local, setOnline: (v) => { online = v; } };
}
const paths = async (s) => (await s.list('')).map((e) => e.path).sort();
const deletions = (out) => out.plan.items.filter((i) => i.action === 'delete-remote');

test('a download with online-only: recordings of a song that is not pinned stay in the cloud; the library still lists the song with its recording', async () => {
    const t = await setup();
    // one sync: the descriptions come down, and the pinned song's recording follows in the same sync
    const first = await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });
    assert.equal(first.status, 'done');
    const here = await paths(t.local);
    assert.ok(!here.includes(`${A}/alpha.mp3`), 'not on the device');
    assert.ok(here.includes(`${B}/beta.mp3`), 'the pinned song is whole');
    assert.ok(!here.includes(`${A}/Alpha.gp`), 'a score stays in the cloud too, whatever its size');
    assert.ok(here.includes(`${B}/Beta.gp`), 'the pinned song\'s score comes down');
    const view = await t.lib.conversionContext();
    const listed = (await view.store.list('')).map((e) => e.path);
    assert.ok(listed.includes(`${A}/alpha.mp3`), 'the library\'s view lists it');
    assert.ok((await view.store.stat(`${A}/alpha.mp3`)).version.startsWith(CLOUD_ONLY), 'a cloud-only entry');
    assert.equal(await t.lib.isCloudOnly(`${A}/alpha.mp3`), true);
    const stats = await t.lib.stats();
    assert.ok(!stats.entries.some((e) => e.path === `${A}/alpha.mp3`), 'storage use counts only what is on the device');
    assert.ok(t.lib.listSongs().some((s) => s.path === A), 'the song is listed');
});

test('opening a cloud-only recording brings it down; offline it says so and writes nothing', async () => {
    const t = await setup();
    await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });
    const { store } = await t.lib.conversionContext();
    t.setOnline(false);
    await assert.rejects(store.read(`${A}/alpha.mp3`), (e) => e.name === 'CloudOnlyError' && e.offline && /Connect to the internet/.test(e.message));
    assert.ok(!(await paths(t.local)).includes(`${A}/alpha.mp3`));
    t.setOnline(true);
    const bytes = await store.read(`${A}/alpha.mp3`);
    assert.equal(bytes.length, KEEP_ALWAYS_BYTES + 5000);
    assert.ok((await paths(t.local)).includes(`${A}/alpha.mp3`), 'now on the device');
    assert.equal(await t.lib.isCloudOnly(`${A}/alpha.mp3`), false);
    const next = await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });
    assert.equal(next.plan.items.some((i) => i.path === `${A}/alpha.mp3`), false, 'the opened file needs nothing more');
    assert.equal(next.plan.items.length, 0, 'the next sync is quiet: the pinned song came down whole in the first one');
    assert.equal(deletions(next).length, 0);
});

test('Remove local copies frees only what the cloud holds, never the pinned song; the syncs after it remove nothing in the cloud', async () => {
    const t = await setup({ hybrid: false });   // everything comes down first
    await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });
    await t.lib.refresh();
    assert.ok((await paths(t.local)).includes(`${A}/alpha.mp3`));
    const est = await t.lib.estimateEviction();
    assert.equal(est.files, 2);
    const ev = await t.lib.evictTree(t.remote, { location: LOC });
    assert.deepEqual(ev.removed.sort(), [`${A}/Alpha.gp`, `${A}/alpha.mp3`], 'the score and the recording; not the pinned Beta, not descriptions');
    for (let i = 0; i < 3; i++) assert.equal(deletions(await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null })).length, 0);
    assert.equal((await t.remote.list('')).length, 6, 'the cloud keeps every file');
});

test('a delete the person asks for removes a cloud-only file in the cloud at the next sync', async () => {
    const t = await setup();
    await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });
    const { store } = await t.lib.conversionContext();
    assert.equal(await store.delete(`${A}/alpha.mp3`), true);
    const next = await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });
    assert.deepEqual(deletions(next).map((i) => i.path), [`${A}/alpha.mp3`]);
    assert.equal(await t.remote.stat(`${A}/alpha.mp3`), null);
});

test('undo of a download under online-only removes nothing in the cloud: the reset baseline is never turned into removals', async () => {
    const t = await setup();
    const ctx = await t.lib.conversionContext();
    const res = await runDownload({ kv: ctx.kv, store: ctx.store, location: LOC, syncTree: ({ shouldStop, onProgress }) => t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null, shouldStop, onProgress }) });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(await t.lib.isCloudOnly(`${A}/alpha.mp3`), true);
    const undo = await undoConversion({ store: ctx.store, kv: ctx.kv });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    assert.deepEqual(await ctx.kv.get(treeBaselineKey(LOC)), { at: 0, files: {} }, 'the baseline was forgotten, and not marked afterwards');
    const next = await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });
    assert.equal(deletions(next).length, 0);
    assert.equal((await t.remote.list('')).length, 6);
});

test('opening through the library says it is downloading (and why not, offline); Manage files does not call a cloud-only recording missing', async () => {
    const t = await setup();
    await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });
    await t.lib.refresh();
    const seen = [];
    const saved = { dispatchEvent: globalThis.dispatchEvent, CustomEvent: globalThis.CustomEvent };
    globalThis.CustomEvent = class { constructor(type, o) { this.type = type; this.detail = o?.detail; } };
    globalThis.dispatchEvent = (e) => { seen.push([e.type, e.detail.phase]); return true; };
    try {
        t.setOnline(false);
        await assert.rejects(t.lib.readFile(`${A}/alpha.mp3`));
        t.setOnline(true);
        assert.ok((await t.lib.readFile(`${A}/alpha.mp3`)).length > 0);
        assert.ok((await t.lib.readFile(`${B}/Beta.gp`)).length > 0, 'a file on the device: no event');
    } finally { globalThis.dispatchEvent = saved.dispatchEvent; globalThis.CustomEvent = saved.CustomEvent; }
    assert.deepEqual(seen, [['folderLibrary:cloudFetch', 'start'], ['folderLibrary:cloudFetch', 'error'], ['folderLibrary:cloudFetch', 'start'], ['folderLibrary:cloudFetch', 'done']]);
    const t2 = await setup();
    await t2.lib.syncTree(t2.remote, { location: LOC, confirmed: true, history: null });
    await t2.lib.refresh();
    const m = t2.lib.manage(A);
    assert.ok(m, 'Manage files has the song');
    assert.ok(m.root.files.some((f) => f.path === `${A}/alpha.mp3`), 'the song folder lists the cloud-only recording (what "missing" is measured against)');
    assert.equal(JSON.stringify(m.unmapped?.missing || []).includes('alpha.mp3'), false, 'and it is not listed as missing');
});

// ---- packs: a .mpak can stay in the cloud; the list reads its cached summary ----
const P = 'Band/Album/Packed';
const packBytes = (title, sha) => { const json = JSON.stringify({ id: 'pk-1', title, artist: 'Band', scores: [{ id: 'gp', sha256: sha, format: 'gp', path: 'score/p.gp' }], recordings: [] }); return enc.encode(json.padEnd(KEEP_ALWAYS_BYTES + 2000, ' ')); };
const readJsonPack = async (store, { path }) => { const j = JSON.parse(new TextDecoder().decode(await store.read(path))); return { id: j.id, title: j.title, artist: j.artist, scores: j.scores, recordings: j.recordings, warnings: [] }; };

async function packSetup({ hybrid = true, fake = createFakeIndexedDb(), stores = null } = {}) {
    let remote, local;
    if (stores) ({ remote, local } = stores); else {
        remote = createMemoryStore(); await remote.open({ create: true });
        await remote.write(`${P}/song.json`, SONG(), { ifVersion: null });
        await remote.write(`${P}/Packed.mpak`, packBytes('Packed', 'a'.repeat(64)), { ifVersion: null });
        local = createMemoryStore(); await local.open({ create: true });
    }
    const ls = new Map([[FOLDER_LIBRARY_FLAG_KEY, '1'], ['majestictab_sync_hybrid', hybrid ? '1' : '0']]);
    let online = true;
    const reads = [];
    const lib = createFolderLibrary({
        storage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null) }, ...fake,
        readPack: async (st, info) => { reads.push([st === remote ? 'cloud' : 'here', info.path]); return readJsonPack(st, info); },
        createStore: async () => local, hashFile: async (p) => `h:${p}`,
        openRemote: async () => (online ? { remote, location: LOC } : null),
    });
    await lib.refresh();
    return { lib, remote, local, reads, fake, setOnline: (v) => { online = v; } };
}
const packView = (lib) => lib.listSongs().find((s) => s.path === P);
const sync = (t) => t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null });

test('a cloud-only pack is listed from its summary, read from the cloud copy at sync: the pack does not come down', async () => {
    const t = await packSetup();
    await sync(t);
    assert.ok(!(await paths(t.local)).includes(`${P}/Packed.mpak`), 'the pack stays in the cloud');
    assert.ok(t.reads.some(([w, p]) => w === 'cloud' && p === `${P}/Packed.mpak`), 'its summary was read from the cloud copy');
    await t.lib.refresh();
    const v = packView(t.lib);
    assert.deepEqual(v.packIds, ['pk-1'], 'the song is listed with its pack');
    assert.ok(!(await paths(t.local)).includes(`${P}/Packed.mpak`), 'still not downloaded by the refresh');
});

test('opening a cloud-only pack brings it down', async () => {
    const t = await packSetup();
    await sync(t);
    const src = await t.lib.fileSource(`${P}/Packed.mpak`);
    assert.ok(src, 'the pack can be opened');
    const bytes = await t.lib.readFile(`${P}/Packed.mpak`);
    assert.equal(JSON.parse(new TextDecoder().decode(bytes)).title, 'Packed');
    assert.ok((await paths(t.local)).includes(`${P}/Packed.mpak`));
});

test('a cloud change to a cloud-only pack refreshes its summary at the next sync, still without downloading it', async () => {
    const t = await packSetup();
    await sync(t);
    const st = await t.remote.stat(`${P}/Packed.mpak`);
    await t.remote.write(`${P}/Packed.mpak`, packBytes('Packed', 'b'.repeat(64)), { ifVersion: st.version });
    await sync(t);
    await t.lib.refresh();
    assert.ok(!(await paths(t.local)).includes(`${P}/Packed.mpak`));
    const v = packView(t.lib);
    assert.ok(JSON.stringify(v.scores).includes('b'.repeat(64)), 'the list shows the new version\'s score');
    assert.ok(!JSON.stringify(v.scores).includes('a'.repeat(64)));
});

test('a pack with no cached summary is brought down, never dropped from the list', async () => {
    const t = await packSetup();
    await sync(t);
    const { kv } = await t.lib.conversionContext();
    await kv.delete(`packSummary:${P}/Packed.mpak`);
    // the next start of the app (nothing in memory): the list reads the pack, finds no summary, and brings the pack down
    const next = await packSetup({ fake: t.fake, stores: { remote: t.remote, local: t.local } });
    assert.deepEqual(packView(next.lib).packIds, ['pk-1'], 'still listed');
    assert.ok((await paths(t.local)).includes(`${P}/Packed.mpak`), 'downloaded to read it');
});

test('pinning a song with a cloud-only pack brings the pack down at the next sync', async () => {
    const t = await packSetup();
    await sync(t);
    const st = await t.remote.stat(`${P}/song.json`);
    await t.remote.write(`${P}/song.json`, SONG({ pinned: true }), { ifVersion: st.version });   // pinned on another device
    await sync(t);
    assert.ok((await paths(t.local)).includes(`${P}/Packed.mpak`));
});

test('Remove local copies of a pack keeps its summary, the list still shows it, and the syncs after remove nothing in the cloud', async () => {
    const t = await packSetup({ hybrid: false });
    await sync(t);
    await t.lib.refresh();
    assert.ok((await paths(t.local)).includes(`${P}/Packed.mpak`));
    const ev = await t.lib.evictTree(t.remote, { location: LOC });
    assert.deepEqual(ev.removed, [`${P}/Packed.mpak`]);
    await t.lib.refresh();
    assert.deepEqual(packView(t.lib).packIds, ['pk-1'], 'listed from the kept summary');
    assert.ok(!(await paths(t.local)).includes(`${P}/Packed.mpak`), 'not brought back by the refresh');
    for (let i = 0; i < 3; i++) assert.equal(deletions(await sync(t)).length, 0);
    assert.ok(await t.remote.stat(`${P}/Packed.mpak`));
});

test('a backup is always complete: files kept in the cloud are read into it (not kept on the device); offline or cancelled, no backup at all', async () => {
    const t = await setup();
    await sync(t);
    const phases = [];
    const got = await t.lib.backupTree({ onProgress: (p) => phases.push(p.phase) });
    const inBackup = got.files.find((f) => f.path === `${A}/alpha.mp3`);
    assert.ok(inBackup, 'the cloud-only recording is in the backup');
    assert.equal(inBackup.size, KEEP_ALWAYS_BYTES + 5000);
    assert.ok(phases.includes('cloud'), 'shown as the backup\'s cloud downloads');
    assert.ok(!(await paths(t.local)).includes(`${A}/alpha.mp3`), 'not kept on the device afterwards');
    assert.equal(await t.lib.isCloudOnly(`${A}/alpha.mp3`), true);
    t.setOnline(false);
    await assert.rejects(t.lib.backupTree({}), (e) => /Connect to the internet to finish the backup/.test(e.message));
    t.setOnline(true);
    await assert.rejects(t.lib.backupTree({ shouldStop: () => true }), (e) => e.cancelled === true && /Nothing was saved/.test(e.message));
    // a cloud read that fails part way also stops the whole backup
    const st = await t.remote.stat(`${A}/alpha.mp3`);
    await t.remote.delete(`${A}/alpha.mp3`, { ifVersion: st.version });
    await assert.rejects(t.lib.backupTree({}), (e) => /could not be downloaded/.test(e.message));
});

// ---- loose scores: a .gp can stay in the cloud; the list reads its cached hash ----
const S = 'Band/Album/Scored';
const scoreBytes = (c) => { const b = new Uint8Array(KEEP_ALWAYS_BYTES + 3000); b.fill(c.charCodeAt(0)); return b; };
const { sha256 } = await import('../src/mpak/core/index.js');

async function scoreSetup({ hybrid = true, fake = createFakeIndexedDb(), stores = null } = {}) {
    let remote, local;
    if (stores) ({ remote, local } = stores); else {
        remote = createMemoryStore(); await remote.open({ create: true });
        await remote.write(`${S}/song.json`, SONG(), { ifVersion: null });
        await remote.write(`${S}/Scored.gp5`, scoreBytes('x'), { ifVersion: null });
        local = createMemoryStore(); await local.open({ create: true });
    }
    const ls = new Map([[FOLDER_LIBRARY_FLAG_KEY, '1'], ['majestictab_sync_hybrid', hybrid ? '1' : '0']]);
    let online = true;
    const lib = createFolderLibrary({   // no hashFile: real sha256 of the bytes, as in the app
        storage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null) }, ...fake, readPack: noPack,
        createStore: async () => local, openRemote: async () => (online ? { remote, location: LOC } : null),
    });
    await lib.refresh();
    return { lib, remote, local, fake, setOnline: (v) => { online = v; } };
}
const scoreView = (lib) => lib.listSongs().find((s) => s.path === S);
const hasScore = (lib, sha) => JSON.stringify(scoreView(lib)?.scores || []).includes(sha);

test('a cloud-only score is listed by its cached hash, read from the cloud copy at sync and not kept', async () => {
    const t = await scoreSetup();
    await sync(t);
    await t.lib.refresh();
    assert.ok(!(await paths(t.local)).includes(`${S}/Scored.gp5`), 'the score stays in the cloud');
    assert.ok(hasScore(t.lib, await sha256(scoreBytes('x'))), 'the song is listed with its score');
});

test('opening a cloud-only score brings it down', async () => {
    const t = await scoreSetup();
    await sync(t);
    const bytes = await t.lib.readFile(`${S}/Scored.gp5`);
    assert.equal(bytes.length, KEEP_ALWAYS_BYTES + 3000);
    assert.ok((await paths(t.local)).includes(`${S}/Scored.gp5`));
});

test('a cloud change to a cloud-only score refreshes its hash at the next sync, still without keeping it', async () => {
    const t = await scoreSetup();
    await sync(t);
    const st = await t.remote.stat(`${S}/Scored.gp5`);
    await t.remote.write(`${S}/Scored.gp5`, scoreBytes('y'), { ifVersion: st.version });
    await sync(t);
    await t.lib.refresh();
    assert.ok(!(await paths(t.local)).includes(`${S}/Scored.gp5`));
    assert.ok(hasScore(t.lib, await sha256(scoreBytes('y'))), 'the new version\'s hash');
    assert.ok(!hasScore(t.lib, await sha256(scoreBytes('x'))));
});

test('a score whose cached hash is gone is never dropped from the list (the reconcile table still has it; with neither, it is brought down as packs are)', async () => {
    const t = await scoreSetup();
    await sync(t);
    const { kv } = await t.lib.conversionContext();
    await kv.delete(`scoreHash:${S}/Scored.gp5`);
    const next = await scoreSetup({ fake: t.fake, stores: { remote: t.remote, local: t.local } });   // a new start: nothing in memory
    assert.ok(hasScore(next.lib, await sha256(scoreBytes('x'))), 'still listed with its score');
});

test('pinning a song with a cloud-only score brings it down at the next sync', async () => {
    const t = await scoreSetup();
    await sync(t);
    const st = await t.remote.stat(`${S}/song.json`);
    await t.remote.write(`${S}/song.json`, SONG({ pinned: true }), { ifVersion: st.version });
    await sync(t);
    assert.ok((await paths(t.local)).includes(`${S}/Scored.gp5`));
});

test('Remove local copies of a score keeps its hash, the list still shows it, and the syncs after remove nothing in the cloud', async () => {
    const t = await scoreSetup({ hybrid: false });
    await sync(t);
    await t.lib.refresh();
    assert.ok((await paths(t.local)).includes(`${S}/Scored.gp5`));
    const ev = await t.lib.evictTree(t.remote, { location: LOC });
    assert.deepEqual(ev.removed, [`${S}/Scored.gp5`]);
    await t.lib.refresh();
    assert.ok(hasScore(t.lib, await sha256(scoreBytes('x'))), 'listed from the kept hash');
    assert.ok(!(await paths(t.local)).includes(`${S}/Scored.gp5`), 'not brought back by the refresh');
    for (let i = 0; i < 3; i++) assert.equal(deletions(await sync(t)).length, 0);
    assert.ok(await t.remote.stat(`${S}/Scored.gp5`));
});

test('undo of a download removes a recording opened on demand since (it is the cloud\'s copy), and keeps one the person changed (found in the two-device run)', async () => {
    const t = await setup();
    const ctx = await t.lib.conversionContext();
    const res = await runDownload({ kv: ctx.kv, store: ctx.store, location: LOC, syncTree: ({ shouldStop, onProgress }) => t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null, shouldStop, onProgress }) });
    assert.equal(res.ok, true);
    await t.lib.readFile(`${A}/alpha.mp3`);   // opened: it came down
    const { undoPlan } = await import('../src/storage/libraryConversion.js');
    const plan = await undoPlan({ store: ctx.store, kv: ctx.kv });
    assert.ok(plan.remove.includes(`${A}/alpha.mp3`), 'part of the download');
    assert.ok(!plan.changed.includes(`${A}/alpha.mp3`));
    // the same file changed by the person after it came down is theirs: kept unless ticked
    const st = await t.local.stat(`${A}/alpha.mp3`);
    await t.local.write(`${A}/alpha.mp3`, enc.encode('edited here'), { ifVersion: st.version });
    const plan2 = await undoPlan({ store: ctx.store, kv: ctx.kv });
    assert.ok(plan2.changed.includes(`${A}/alpha.mp3`));
});

test('group loose stems of a song kept in the cloud: the stems move inside the cloud (nothing comes down), the records follow, and the next sync changes nothing more', async () => {
    const remote = createMemoryStore(); await remote.open({ create: true });
    const S = 'Band/Album/Stemmy';
    const { sha256 } = await import('../src/mpak/core/index.js');
    const stem = async (id, file, extra = {}) => ({ id, role: 'stem', label: id, sources: [{ type: 'file', path: file, size: big(file[0]).length, sha256: await sha256(big(file[0])) }], stem: { instrument: 'guitar' }, ...extra });
    const song = { format: 'majestictab_song', version: 1, tabs: {}, recordings: [await stem('stem-1', 'g.m4a'), await stem('stem-2', 'b.m4a', { syncFrom: 'stem-1' })], sync: [{ recording: 'stem-1', score: 'h:x', file: 'sync/stem-1.x.json' }] };
    for (const [p, b] of [[`${S}/song.json`, enc.encode(JSON.stringify(song))], [`${S}/Stemmy.gp`, enc.encode('score s')], [`${S}/g.m4a`, big('g')], [`${S}/b.m4a`, big('b')],
        [`${S}/sync/stem-1.x.json`, enc.encode(JSON.stringify({ version: 1, recording: 'stem-1', anchorType: 'bar', points: [] }))]]) await remote.write(p, b, { ifVersion: null });
    const local = createMemoryStore(); await local.open({ create: true });
    const ls = new Map([[FOLDER_LIBRARY_FLAG_KEY, '1'], ['majestictab_sync_hybrid', '1']]);
    const lib = createFolderLibrary({ storage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null) }, ...createFakeIndexedDb(), readPack: noPack, createStore: async () => local, hashFile: async (p) => `h:${p}`, openRemote: async () => ({ remote, location: LOC }) });
    await lib.refresh();
    await lib.syncTree(remote, { location: LOC, confirmed: true, history: null });
    assert.ok(!(await paths(local)).includes(`${S}/g.m4a`), 'the stems are in the cloud only');
    const out = await lib.housekeep('groupStems', S, { confirmed: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.ok(!(await paths(local)).some((p) => p.endsWith('.m4a')), 'nothing came down');
    assert.deepEqual((await paths(remote)).filter((p) => p.endsWith('.m4a')), [`${S}/Stems/b.m4a`, `${S}/Stems/g.m4a`], 'moved inside the cloud');
    assert.equal(await lib.isCloudOnly(`${S}/Stems/g.m4a`), true);
    const sync = await lib.syncTree(remote, { location: LOC, confirmed: true, history: null });
    assert.deepEqual(sync.plan.items.filter((i) => i.action !== 'note' && i.change !== 'none').map((i) => [i.action, i.path]).sort(),
        [['upload', `${S}/Stems/stems.json`], ['upload', `${S}/song.json`], ['upload', `${S}/sync/stem-1.x.json`]]);
    const again = await lib.syncTree(remote, { location: LOC, confirmed: true, history: null });
    assert.deepEqual(again.plan.items.filter((i) => i.action !== 'note' && i.change !== 'none'), []);
    const view = lib.snapshot().views.get(S);
    assert.equal(view.recordings.filter((r) => r.role === 'stem').length, 1);
    assert.deepEqual(view.missing, []);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(await remote.read(`${S}/song.json`))).selected, { original: 'sg-Stems' });
});

test('a song whose stems.json was written where the files were not (cloud only) is finished: the files at the top of the folder move into the group', async () => {
    const remote = createMemoryStore(); await remote.open({ create: true });
    const S = 'Band/Album/Half';
    const g = big('g'), b = big('b');
    const song = { format: 'majestictab_song', version: 1, tabs: {}, recordings: [], selected: { original: 'sg-Stems' } };
    const stems = { format: 'majestictab_stems', version: 1, stems: [{ file: 'g.m4a', name: 'G', instrument: 'guitar', size: g.length }, { file: 'b.m4a', name: 'B', instrument: 'bass', size: b.length }] };
    for (const [p, x] of [[`${S}/song.json`, enc.encode(JSON.stringify(song))], [`${S}/Half.gp`, enc.encode('score h')], [`${S}/g.m4a`, g], [`${S}/b.m4a`, b], [`${S}/Stems/stems.json`, enc.encode(JSON.stringify(stems))]]) await remote.write(p, x, { ifVersion: null });
    const local = createMemoryStore(); await local.open({ create: true });
    const ls = new Map([[FOLDER_LIBRARY_FLAG_KEY, '1'], ['majestictab_sync_hybrid', '1']]);
    const lib = createFolderLibrary({ storage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null) }, ...createFakeIndexedDb(), readPack: noPack, createStore: async () => local, hashFile: async (p) => `h:${p}`, openRemote: async () => ({ remote, location: LOC }) });
    await lib.refresh();
    await lib.syncTree(remote, { location: LOC, confirmed: true, history: null });
    assert.equal(lib.snapshot().views.get(S).missing.length, 2);
    const out = await lib.housekeep('groupStems', S, { confirmed: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.finished, true);
    assert.deepEqual((await paths(remote)).filter((p) => p.endsWith('.m4a')), [`${S}/Stems/b.m4a`, `${S}/Stems/g.m4a`]);
    const view = lib.snapshot().views.get(S);
    assert.deepEqual(view.missing, []);
    assert.deepEqual(view.unmapped.audio, []);
    const next = await lib.syncTree(remote, { location: LOC, confirmed: true, history: null });
    assert.deepEqual(next.plan.items.filter((i) => i.action !== 'note' && i.change !== 'none'), []);
});

test('a sync reports the work after the files: reading what stays in the cloud (with a count), then listing the songs', async () => {
    const t = await setup();
    const seen = [];
    const out = await t.lib.syncTree(t.remote, { location: LOC, confirmed: true, history: null, onProgress: (p) => seen.push(p) });
    assert.equal(out.status, 'done');
    const details = seen.filter((p) => p.phase === 'details');
    assert.ok(details.some((p) => p.name === `${A}/Alpha.gp`), 'the cloud-only score is named while it is read');
    assert.deepEqual([details.at(-1).current, details.at(-1).total], [details.at(-1).total, details.at(-1).total], 'it ends at the total');
    const at = (phase) => seen.findIndex((p) => p.phase === phase);
    assert.ok(at('details') > seen.findIndex((p) => p.phase === 'files' && p.name === '') && at('library') > at('details'), 'the files, then the details, then the list');
    const lastFiles = seen.filter((p) => p.phase === 'files').at(-1);
    assert.equal(lastFiles.current, lastFiles.total, 'the file count reaches its total only when every file is done');
});
