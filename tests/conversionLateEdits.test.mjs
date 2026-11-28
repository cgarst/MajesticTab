// Run with: node --test tests/conversionLateEdits.test.mjs
// The cloud hand-over, step 2: a device that downloads a library another device converted carries over what changed in its own old library after
// that device's source time. Device A converts its old library and syncs it up; device B (the same old library plus later edits) downloads it and
// carries: an edit after (carried), an edit before (not), a song added after (carried), a song removed here (listed only), a setlist changed after
// (merged) and a pin (never carried, no time). A marker with no source time carries nothing. Undo, local only, removes what was carried too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { sha256 } from '../src/mpak/core/index.js';
import { openLiveLibrary } from '../src/conversionLiveSource.js';
import { planConversion, runConversion, runDownload, undoConversion, conversionStatus } from '../src/storage/libraryConversion.js';
import { runTreeSync, emptyBaseline, treeBaselineKey } from '../src/storage/treeSync.js';
import { markAfterTreeSync, readConversionMarker } from '../src/storage/conversionMarker.js';
import { collectLateEdits, carryLateEdits } from '../src/conversionLateEdits.js';
import { planLateEdits } from '../src/storage/lateEdits.js';
import { readSongJson } from '../src/storage/songJson.js';

const enc = new TextEncoder();
const bytes = (s, n = 0) => { const b = new Uint8Array(n || s.length); if (n) for (let i = 0; i < n; i++) b[i] = (i * 7 + s.charCodeAt(0)) % 251; else b.set(enc.encode(s)); return b; };
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const newKv = () => { const m = new Map(); return { get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : null), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async (k) => { m.delete(k); } }; };
const RULE = { packRule: 'signals', ambiguous: 'loose' };
const T0 = Date.parse('2026-11-20T00:00:00.000Z');   // when device A read its old library
const BEFORE = T0 - 86400000, AFTER = T0 + 86400000;

/** One device's old library, as fake live stores (the shape conversionLiveSource and conversionLateEdits read). */
function oldLibrary({ songs, stored, audio, setlists, baseline = null, sync = {} }) {
    const live = {
        getAllSongs: async () => structuredClone(songs),
        getRecents: async () => [],
        getAllSetlists: async () => structuredClone(setlists),
        settings: () => ({}),
        listSoundFonts: async () => [], getSoundFontData: async () => null,
        listClasstab: async () => [], getClasstabData: async () => null,
        storedFileBytes: async (id) => stored.get(id)?.data || null,
        listAudio: async () => [...audio.values()].map((a) => structuredClone(a.meta)),
        audioBytes: async (id) => audio.get(id)?.data || null,
        songKeys: (s) => [`${s.artist} - ${s.title}`],
        attachedAudio: () => [],
        videos: () => [],
        describeSong: async (song, { forceAudioIds = [], excludeAudioIds = [], createdAt }) => {
            const tab = song.tabOptions[0];
            const score = stored.get(tab.fileStoreId).data;
            const files = new Map([[`score/${tab.name}`, { blob: new Blob([score]), length: score.length }]]);
            const manifest = { format: 'mpak', version: 1, id: `pk-${song.id}`, createdAt, song: { title: song.title, artist: song.artist }, scores: [{ id: 'gp', path: `score/${tab.name}`, format: 'gp5', sha256: await sha256(score), size: score.length }], recordings: [] };
            for (const [i, id] of forceAudioIds.filter((x) => !excludeAudioIds.includes(x)).entries()) {
                const a = audio.get(id);
                files.set(`audio/${a.meta.name}`, { audioId: id, length: a.data.length });
                manifest.recordings.push({ id: i ? `audio-${i}` : 'original', role: i ? 'alternate' : 'original', sources: [{ type: 'file', path: `audio/${a.meta.name}`, sha256: await sha256(a.data), size: a.data.length }] });
            }
            return { manifest, files, packId: `pk-${song.id}` };
        },
    };
    const deps = {
        live,
        getAllSongs: live.getAllSongs,
        getAllSetlists: live.getAllSetlists,
        storedFiles: async () => [...stored.entries()].map(([id, s]) => ({ id, savedAt: s.savedAt })),
        listAudio: live.listAudio,
        keysOf: live.songKeys,
        syncTimes: (keys) => keys.flatMap((k) => sync[k] || []),
        oldBaseline: () => baseline,
        packIdOf: (s) => s.packId || `pk-${s.id}`,
    };
    return deps;
}

const song = (id, title, file, extra = {}) => ({ id, title, artist: 'The Beatles', album: 'White Album', addedAt: BEFORE, defaultTabId: `t${id}`, tabOptions: [{ id: `t${id}`, name: `${title}.gp5`, fileStoreId: file, fileType: 'gp', addedAt: BEFORE }], ...extra });

function deviceA() {
    const stored = new Map([['f1', { data: bytes('blackbird'), savedAt: BEFORE }], ['f2', { data: bytes('julia'), savedAt: BEFORE }], ['f3', { data: bytes('mother'), savedAt: BEFORE }]]);
    const audio = new Map([['a1', { meta: { id: 'a1', name: 'take.mp3', type: 'audio/mpeg', size: 900, songKeys: ['The Beatles - Blackbird'], savedAt: BEFORE }, data: bytes('a', 900) }]]);
    const songs = [song('s1', 'Blackbird', 'f1'), song('s2', 'Julia', 'f2'), song('s3', 'Mother Nature', 'f3', { packId: 'pk-s3' })];
    const setlists = [{ id: 'l1', name: 'Friday', createdAt: BEFORE, updatedAt: BEFORE, items: [{ id: 'i1', songId: 's2' }] }];
    return { stored, audio, songs, setlists };
}

/** Device B: A's old library plus later edits on B. */
function deviceB() {
    const a = deviceA();
    a.stored.set('f2', { data: bytes('julia'), savedAt: T0 - 1000 });                       // stored again before the conversion: not carried
    a.audio.set('a9', { meta: { id: 'a9', name: 'later.mp3', type: 'audio/mpeg', size: 700, songKeys: ['The Beatles - Blackbird'], savedAt: AFTER }, data: bytes('z', 700) });   // a recording added after
    a.stored.set('f4', { data: bytes('rocky'), savedAt: AFTER });
    a.songs = a.songs.filter((s) => s.id !== 's3');                                          // removed here since the last old sync
    a.songs.find((s) => s.id === 's2').pinned = true;                                        // a pin: no time, never carried
    a.songs.push(song('s4', 'Rocky Raccoon', 'f4', { addedAt: AFTER }));                     // added after
    a.setlists = [{ id: 'l1', name: 'Friday', createdAt: BEFORE, updatedAt: AFTER, items: [{ id: 'i1', songId: 's2' }, { id: 'i2', songId: 's4' }] }];
    const baseline = { items: { 'p:pk-s3': 'fp3', 'p:pk-s1': 'fp1' } };
    return { ...a, baseline };
}

async function convertAndUpload() {
    const A = deviceA();
    const depsA = oldLibrary(A);
    const opened = await openLiveLibrary(depsA.live, { exportedAt: new Date(T0).toISOString() });
    const { plan } = await planConversion(opened, { deviceId: 'mac', ...RULE });
    const storeA = await mem(), kvA = newKv();
    const res = await runConversion({ store: storeA, kv: kvA, opened, plan, deviceId: 'mac', rule: RULE });
    assert.equal(res.ok, true, JSON.stringify(res.run?.stopped || res.reason));
    const remote = await mem();
    await remote.write('library.json', enc.encode(JSON.stringify({ format: 'majestictab_library', songs: [{ id: 's3', packId: 'pk-s3', artist: 'The Beatles', title: 'Mother Nature' }] })), { ifVersion: null });
    const up = await runTreeSync({ local: storeA, remote, baseline: emptyBaseline(), confirmed: true });
    assert.equal(up.status, 'done');
    assert.equal(await markAfterTreeSync({ kv: kvA, remote, location: 'loc', report: up.report, songs: 3, device: 'Mac' }), 'written');
    return { remote };
}

async function download(remote, { marker }) {
    const B = deviceB();
    const depsB = oldLibrary(B);
    const local = await mem(), kv = newKv(), location = 'drive|lib';
    const syncTree = async ({ shouldStop, onProgress } = {}) => {
        const baseline = (await kv.get(treeBaselineKey(location))) || emptyBaseline();
        const out = await runTreeSync({ local, remote, baseline, confirmed: true, shouldStop, onProgress });
        if (out.status === 'done') await kv.put(treeBaselineKey(location), out.baseline);
        return out;
    };
    const late = await collectLateEdits({ marker, location, remote, deps: depsB });
    const carry = () => carryLateEdits({ store: local, late, rule: marker.rule, deviceId: 'phone', deps: depsB });
    const res = await runDownload({ kv, store: local, syncTree, carry, marker, location });
    return { res, local, kv, late, syncTree, B };
}

test('the marker records the source time and the rule', async () => {
    const { remote } = await convertAndUpload();
    const m = await readConversionMarker(remote);
    assert.equal(m.sourceAt, T0);
    assert.deepEqual(m.rule, RULE);
});

test('carried: a recording added after, a song added after, a setlist changed after; not carried: an edit before, a pin, a removal (listed)', async () => {
    const { remote } = await convertAndUpload();
    const marker = await readConversionMarker(remote);
    const { res, local, kv, late } = await download(remote, { marker });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(late.carry.map((c) => [c.name, c.why]).sort(), [['The Beatles - Blackbird', ['a recording was added']], ['The Beatles - Rocky Raccoon', ['added after the conversion']]]);
    assert.ok(!late.carry.some((c) => c.songId === 's2'), 'a file stored again before the conversion, and a pin, are not carried');
    assert.deepEqual(late.setlists, [{ id: 'l1', name: 'Friday' }]);
    assert.deepEqual(late.deleted, ['The Beatles - Mother Nature'], 'a removal is listed by name');
    assert.ok(late.notCarried.some((t) => /pins/.test(t)));
    assert.ok(late.notCarried.some((t) => /Removals aren't carried over/.test(t)));
    const paths = (await local.list('')).map((e) => e.path);
    assert.ok(paths.includes('The Beatles/White Album/Blackbird/later.mp3'), 'the recording added after is in the new library');
    assert.ok(paths.includes('The Beatles/White Album/Rocky Raccoon/Rocky Raccoon.gp5'), 'the song added after is in the new library');
    assert.ok(paths.includes('The Beatles/White Album/Mother Nature/song.json'), 'the song removed here is not removed from the new library');
    assert.ok(!paths.some((p) => p.includes('(conflict')), 'nothing differed: no conflict copies');
    const bb = await readSongJson(local, 'The Beatles/White Album/Blackbird');
    assert.equal(bb.doc.recordings.length, 2, 'song.json merged: the downloaded recording and the carried one');
    const setlist = JSON.parse(new TextDecoder().decode(await local.read('_library/setlists/l1.json')));
    assert.deepEqual(setlist.entries.map((e) => e.path).sort(), ['The Beatles/White Album/Julia', 'The Beatles/White Album/Rocky Raccoon'], 'the setlist merged with the later entry');
    const m = await conversionStatus(kv);
    assert.deepEqual(m.carried.carried.map((c) => c.name).sort(), ['The Beatles - Blackbird', 'The Beatles - Rocky Raccoon']);
    assert.ok(m.carried.written.added >= 2);
    assert.ok(m.planned.includes('The Beatles/White Album/Blackbird/later.mp3'), 'carried files belong to the download, for its undo');
});

test('a carried file that differs from the downloaded one is kept beside it as a conflict copy, never over it', async () => {
    const { remote } = await convertAndUpload();
    const marker = await readConversionMarker(remote);
    // B edited Julia's tab file after the conversion: different bytes at the same path
    const B = deviceB();
    B.stored.set('f2', { data: bytes('julia edited on the phone'), savedAt: AFTER });
    const depsB = oldLibrary(B);
    const local = await mem(), kv = newKv();
    const syncTree = () => runTreeSync({ local, remote, baseline: emptyBaseline(), confirmed: true });
    const late = await collectLateEdits({ marker, location: 'l', remote, deps: depsB });
    assert.ok(late.carry.some((c) => c.songId === 's2' && c.why.includes('a tab file changed')));
    const res = await runDownload({ kv, store: local, syncTree, carry: () => carryLateEdits({ store: local, late, rule: marker.rule, deps: depsB }), marker, location: 'l' });
    assert.equal(res.ok, true);
    assert.equal(new TextDecoder().decode(await local.read('The Beatles/White Album/Julia/Julia.gp5')), 'julia', 'the downloaded file stays');
    const copy = (await local.list('')).map((e) => e.path).find((p) => p.startsWith('The Beatles/White Album/Julia/Julia (conflict'));
    assert.ok(copy, 'the carried version is kept beside it');
    assert.equal(new TextDecoder().decode(await local.read(copy)), 'julia edited on the phone');
});

test('a marker without a source time carries nothing, and says so', async () => {
    const plan = planLateEdits({ sourceAt: null, facts: [{ song: { id: 's', title: 'X', addedAt: Date.now() } }], setlists: [{ id: 'l', updatedAt: Date.now() }], deleted: ['Gone'] });
    assert.deepEqual([plan.known, plan.carry.length, plan.setlists.length], [false, 0, 0]);
    assert.match(plan.notCarried[0], /didn't record when it converted, so nothing from this device was carried over/);
    assert.deepEqual(plan.deleted, ['Gone']);
    const { remote } = await convertAndUpload();
    const m = await readConversionMarker(remote);
    const { res, local, kv } = await download(remote, { marker: { ...m, sourceAt: null } });
    assert.equal(res.ok, true);
    assert.equal((await local.list('')).some((e) => e.path.includes('Rocky Raccoon')), false, 'nothing carried');
    assert.equal((await conversionStatus(kv)).carried.known, false);
});

test('sync points changed after carry the song', () => {
    const plan = planLateEdits({ sourceAt: 100, facts: [{ song: { id: 'a', title: 'A', addedAt: 1 }, syncTimes: [50, 150] }, { song: { id: 'b', title: 'B', addedAt: 1 }, syncTimes: [50] }] });
    assert.deepEqual(plan.carry.map((c) => [c.songId, c.why]), [['a', ['sync points changed']]]);
});

test('Undo, local only, removes what was carried too; the cloud keeps everything, and the next sync brings the library back', async () => {
    const { remote } = await convertAndUpload();
    const marker = await readConversionMarker(remote);
    const { res, local, kv, syncTree } = await download(remote, { marker });
    assert.equal(res.ok, true);
    const cloudBefore = (await remote.list('')).map((e) => e.path).sort();
    const undo = await undoConversion({ store: local, kv });
    assert.equal(undo.ok, true, JSON.stringify(undo));
    assert.deepEqual((await local.list('')).map((e) => e.path), [], 'the downloaded files and the carried ones are gone from this device');
    assert.equal(await conversionStatus(kv), null);
    const next = await syncTree();
    assert.equal(next.plan.items.some((i) => i.action === 'delete-remote'), false);
    assert.deepEqual((await remote.list('')).map((e) => e.path).sort(), cloudBefore, 'the cloud is unchanged');
    assert.ok((await local.list('')).some((e) => e.path === 'The Beatles/White Album/Blackbird/song.json'), 'the library comes back');
});

test('wiring: the download screen counts before Download, carries after it, and lists what was and was not carried', async () => {
    const fs = await import('node:fs');
    const dl = fs.readFileSync(new URL('../src/conversionDownloadUi.js', import.meta.url), 'utf8');
    assert.match(dl, /const late = await lateEditsOf\(await downloadPlace\(S\), d\.marker\);/);
    assert.match(dl, /carry: async \(\{ shouldStop \}\) => \{/);
    assert.match(dl, /carryLateEdits\(\{ store: S\.ctx\.store, late, rule: marker\?\.rule \|\| null/);
    assert.match(dl, /H\.sub\('Added from this device'\)/);
    assert.match(dl, /H\.sub\('Removed on this device, still in the new library'\)/);
    assert.match(dl, /H\.sub\('Not carried over'\)/);
    assert.doesNotMatch(fs.readFileSync(new URL('../src/conversionLateEdits.js', import.meta.url), 'utf8'), /\.(write|delete|put)\(|saveSong|deleteSong|setItem/, 'the old library is only read');
});
