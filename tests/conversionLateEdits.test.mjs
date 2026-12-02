// Run with: node --test tests/conversionLateEdits.test.mjs
// The cloud hand-over, step 2 (decided: compare with the old cloud copy, not clocks). Device A converts its old library, syncs the tree up and
// pins in the marker the old cloud layout it converted (per pack the cloud version its copy matched, per setlist a content fingerprint). Device B
// (the same old library, with its own history) downloads and carries what differs from that point:
//   an edit made here and not synced (carried), a song never synced (carried), a song the converter already had (not), an edit pushed to the old
//   cloud before the conversion that the converter never pulled: the gap (carried, as a conflict copy), a removal (listed only), a setlist change
//   (merged), a pin (not carried). Clock drift changes nothing. An older marker falls back to the time cutoff and says so; no time carries nothing.
// Undo, local only, removes what was carried too; the old library is only read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { sha256 } from '../src/mpak/core/index.js';
import { openLiveLibrary } from '../src/conversionLiveSource.js';
import { planConversion, runConversion, runDownload, undoConversion, conversionStatus } from '../src/storage/libraryConversion.js';
import { runTreeSync, emptyBaseline, treeBaselineKey } from '../src/storage/treeSync.js';
import { markAfterTreeSync, readConversionMarker } from '../src/storage/conversionMarker.js';
import { collectLateEdits, carryLateEdits, pinOldCloudHere } from '../src/conversionLateEdits.js';
import { planLateEdits } from '../src/storage/lateEdits.js';
import { readSongJson } from '../src/storage/songJson.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const bytes = (s, n = 0) => { const b = new Uint8Array(n || s.length); if (n) for (let i = 0; i < n; i++) b[i] = (i * 7 + s.charCodeAt(0)) % 251; else b.set(enc.encode(s)); return b; };
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const newKv = () => { const m = new Map(); return { get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : null), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async (k) => { m.delete(k); } }; };
const RULE = { packRule: 'signals', ambiguous: 'loose' };
const T0 = Date.parse('2026-11-20T00:00:00.000Z');   // when device A read its old library
const HOUR = 3600000;
const LOC = 'drive|lib';
const keyOf = (s) => `${s.artist} - ${s.title}`;

/**
 * The old sync's fingerprint of a song, the way packSyncLocal makes it: device-local facts (store times included), so it is only ever compared
 * with the same device's own baseline. Pins are not part of it.
 */
const fpOf = (dev, s) => JSON.stringify([s.title, s.artist, s.album, s.tabOptions.map((t) => [t.name, dev.stored.get(t.fileStoreId)?.savedAt, dec.decode(dev.stored.get(t.fileStoreId)?.data || new Uint8Array())]),
    [...dev.audio.values()].filter((a) => a.meta.songKeys.includes(keyOf(s))).map((a) => [a.meta.id, a.meta.savedAt])]);

/** One device's old library, as fake live stores (the shape conversionLiveSource and conversionLateEdits read). */
function oldLibrary(dev) {
    const { songs, stored, audio, setlists, baseline } = dev;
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
        songKeys: (s) => [keyOf(s)],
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
    return {
        live,
        getAllSongs: live.getAllSongs,
        getAllSetlists: live.getAllSetlists,
        storedFiles: async () => [...stored.entries()].map(([id, s]) => ({ id, savedAt: s.savedAt })),
        listAudio: live.listAudio,
        keysOf: live.songKeys,
        syncTimes: () => [],
        oldBaseline: () => baseline,
        packIdOf: (s) => `pk-${s.id}`,
        packItems: async () => new Map(songs.filter((s) => s.tabOptions.some((t) => stored.has(t.fileStoreId))).map((s) => [`p:pk-${s.id}`, { kind: 'pack', id: `pk-${s.id}`, fp: fpOf(dev, s) }])),
    };
}

const song = (id, title, file, at, extra = {}) => ({ id, title, artist: 'The Beatles', album: 'White Album', addedAt: at, defaultTabId: `t${id}`, tabOptions: [{ id: `t${id}`, name: `${title}.gp5`, fileStoreId: file, fileType: 'gp', addedAt: at }], ...extra });

/** The library both devices shared at the cloud's version v1, with this device's clock `offset` (ms) on every time it records. */
function shared(offset = 0) {
    const at = T0 - 48 * HOUR + offset;
    const stored = new Map([['f1', { data: bytes('blackbird'), savedAt: at }], ['f2', { data: bytes('julia'), savedAt: at }], ['f3', { data: bytes('mother'), savedAt: at }], ['f5', { data: bytes('prudence'), savedAt: at }]]);
    const audio = new Map([['a1', { meta: { id: 'a1', name: 'take.mp3', type: 'audio/mpeg', size: 900, songKeys: ['The Beatles - Blackbird'], savedAt: at }, data: bytes('a', 900) }]]);
    const songs = [song('s1', 'Blackbird', 'f1', at), song('s2', 'Julia', 'f2', at), song('s3', 'Mother Nature', 'f3', at), song('s5', 'Dear Prudence', 'f5', at)];
    const setlists = [{ id: 'l1', name: 'Friday', createdAt: at, updatedAt: at, items: [{ id: 'i1', songId: 's2' }] }];
    return { stored, audio, songs, setlists, baseline: null };
}
/** A baseline as the old sync leaves it: per pack this device's fingerprint then, and the cloud version. */
const baselineOf = (dev, versionOf) => ({ items: Object.fromEntries(dev.songs.map((s) => [`p:pk-${s.id}`, { l: fpOf(dev, s), r: versionOf(s.id) }])) });

/** Device A: last synced at v1 everywhere, no changes of its own. */
function deviceA() { const a = shared(0); a.baseline = baselineOf(a, () => 'v1'); return a; }

/** Device B, with its clock `offset` off. */
function deviceB(offset = 0) {
    const b = shared(offset);
    const later = T0 + 6 * HOUR + offset;
    // The gap: before the conversion B edited Dear Prudence and pushed it (the cloud went to v2); A never pulled it
    b.stored.set('f5', { data: bytes('prudence edited on the phone'), savedAt: T0 - 2 * HOUR + offset });
    b.baseline = baselineOf(b, (id) => (id === 's5' ? 'v2' : 'v1'));
    // After its last sync, on B only:
    b.audio.set('a9', { meta: { id: 'a9', name: 'later.mp3', type: 'audio/mpeg', size: 700, songKeys: ['The Beatles - Blackbird'], savedAt: later }, data: bytes('z', 700) });   // not synced
    b.stored.set('f4', { data: bytes('rocky'), savedAt: later });
    b.songs.push(song('s4', 'Rocky Raccoon', 'f4', later));                                          // never synced
    b.songs = b.songs.filter((s) => s.id !== 's3');                                                   // removed here
    b.songs.find((s) => s.id === 's2').pinned = true;                                                 // a pin: not compared, not carried
    b.setlists = [{ id: 'l1', name: 'Friday', createdAt: b.setlists[0].createdAt, updatedAt: later, items: [{ id: 'i1', songId: 's2' }, { id: 'i2', songId: 's4' }] }];
    return b;
}

async function convertAndUpload({ pin = true } = {}) {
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
    const written = await markAfterTreeSync({ kv: kvA, remote, location: LOC, report: up.report, songs: 4, device: 'Mac', pinOldCloud: pin ? (loc) => pinOldCloudHere(loc, { deps: depsA }) : null });
    assert.equal(written, 'written');
    return { remote };
}

async function download(remote, { marker, B = deviceB() }) {
    const depsB = oldLibrary(B);
    const local = await mem(), kv = newKv();
    const syncTree = async ({ shouldStop, onProgress } = {}) => {
        const baseline = (await kv.get(treeBaselineKey(LOC))) || emptyBaseline();
        const out = await runTreeSync({ local, remote, baseline, confirmed: true, shouldStop, onProgress });
        if (out.status === 'done') await kv.put(treeBaselineKey(LOC), out.baseline);
        return out;
    };
    const late = await collectLateEdits({ marker, location: LOC, remote, deps: depsB });
    const carry = () => carryLateEdits({ store: local, late, rule: marker.rule, deviceId: 'phone', deps: depsB });
    const res = await runDownload({ kv, store: local, syncTree, carry, marker, location: LOC });
    return { res, local, kv, late, syncTree };
}

test('the marker pins the old cloud copy the converting device converted: per pack the version its copy matched, per setlist a fingerprint', async () => {
    const { remote } = await convertAndUpload();
    const m = await readConversionMarker(remote);
    assert.equal(m.sourceAt, T0);
    assert.deepEqual(m.rule, RULE);
    assert.deepEqual(m.oldCloud.packs, { 'pk-s1': 'v1', 'pk-s2': 'v1', 'pk-s3': 'v1', 'pk-s5': 'v1' });
    assert.ok(m.oldCloud.setlists.l1);
});

test('carried by comparison: unsynced edit, never-synced song, the gap (as a conflict copy), a changed setlist; not carried: what the converter had, a pin; a removal listed', async () => {
    const { remote } = await convertAndUpload();
    const marker = await readConversionMarker(remote);
    const { res, local, kv, late } = await download(remote, { marker });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(late.method, 'cloud');
    assert.deepEqual(late.carry.map((c) => [c.songId, c.why[0]]).sort(), [
        ['s1', 'changed on this device and not synced'],
        ['s4', 'never synced from this device'],
        ['s5', 'synced from this device after the other device last synced'],
    ]);
    assert.deepEqual(late.setlists, [{ id: 'l1', name: 'Friday' }]);
    assert.deepEqual(late.deleted, ['The Beatles - Mother Nature']);
    assert.ok(late.notCarried.some((t) => /Pins/.test(t)));
    const paths = (await local.list('')).map((e) => e.path);
    assert.ok(paths.includes('The Beatles/White Album/Blackbird/later.mp3'));
    assert.ok(paths.includes('The Beatles/White Album/Rocky Raccoon/Rocky Raccoon.gp5'));
    assert.ok(paths.includes('The Beatles/White Album/Mother Nature/song.json'), 'a removal here is not carried');
    assert.equal(dec.decode(await local.read('The Beatles/White Album/Dear Prudence/Dear Prudence.gp5')), 'prudence', 'the gap: the downloaded file stays');
    const copy = paths.find((p) => p.startsWith('The Beatles/White Album/Dear Prudence/Dear Prudence (conflict'));
    assert.ok(copy, 'the gap: this device\'s edit is kept beside it, not lost');
    assert.equal(dec.decode(await local.read(copy)), 'prudence edited on the phone');
    assert.ok(!paths.some((p) => p.includes('Julia (conflict')), 'Julia, which the converter had, is not touched');
    assert.equal((await readSongJson(local, 'The Beatles/White Album/Julia')).doc.pinned, undefined, 'a pin made here is not carried');
    assert.equal((await readSongJson(local, 'The Beatles/White Album/Blackbird')).doc.recordings.length, 2, 'song.json merged');
    const setlist = JSON.parse(dec.decode(await local.read('_library/setlists/l1.json')));
    assert.deepEqual(setlist.entries.map((e) => e.path).sort(), ['The Beatles/White Album/Julia', 'The Beatles/White Album/Rocky Raccoon']);
    const m = await conversionStatus(kv);
    assert.deepEqual(m.carried.carried.map((c) => c.songId).sort(), ['s1', 's4', 's5']);
    assert.ok(m.planned.includes('The Beatles/White Album/Blackbird/later.mp3'), 'carried files belong to the download, for its undo');
});

test('clock drift changes nothing: device B\'s clock hours off either way gives the same result', async () => {
    const { remote } = await convertAndUpload();
    const marker = await readConversionMarker(remote);
    const carried = async (offset) => (await collectLateEdits({ marker, location: LOC, remote, deps: oldLibrary(deviceB(offset)) })).carry.map((c) => c.songId).sort();
    const base = await carried(0);
    assert.deepEqual(await carried(-9 * HOUR), base);
    assert.deepEqual(await carried(+9 * HOUR), base);
    assert.deepEqual(await carried(+72 * HOUR), base);
});

test('a carried song that comes out the same as the download is listed as already the same, not as added', async () => {
    const { remote } = await convertAndUpload();
    const marker = await readConversionMarker(remote);
    const B = deviceB();
    // Julia was synced again from B after the conversion (cloud v3) with the same content as the converter's copy
    B.baseline.items['p:pk-s2'] = { l: fpOf(B, B.songs.find((s) => s.id === 's2')), r: 'v3' };
    const { late, kv } = await download(remote, { marker, B });
    assert.ok(late.carry.some((c) => c.songId === 's2'));
    const m = await conversionStatus(kv);
    assert.ok(m.carried.same.includes('The Beatles - Julia'), JSON.stringify(m.carried.same));
    assert.ok(!m.carried.carried.some((c) => c.songId === 's2'));
});

test('an older marker (no pin) falls back to the time cutoff and says so; one with no time either carries nothing', async () => {
    const { remote } = await convertAndUpload({ pin: false });
    const marker = await readConversionMarker(remote);
    assert.equal(marker.oldCloud, null);
    const late = await collectLateEdits({ marker, location: LOC, remote, deps: oldLibrary(deviceB()) });
    assert.equal(late.method, 'time');
    assert.match(late.notCarried[0], /matched by the time they were made/);
    assert.deepEqual(late.carry.map((c) => c.songId).sort(), ['s1', 's4'], 'by time: the edit before the cutoff (the gap) is missed, which is why the comparison replaced it');
    const none = planLateEdits({ sourceAt: null, facts: [{ song: { id: 's', title: 'X', addedAt: Date.now() } }], deleted: ['Gone'] });
    assert.deepEqual([none.known, none.method, none.carry.length], [false, 'none', 0]);
    assert.match(none.notCarried[0], /didn't record when it converted, so nothing from this device was carried over/);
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

test('wiring: the download screen counts before Download, carries after it, and lists what was and was not carried; the old library is only read', async () => {
    const fs = await import('node:fs');
    const dl = fs.readFileSync(new URL('../src/conversionDownloadUi.js', import.meta.url), 'utf8');
    assert.match(dl, /const late = await lateEditsOf\(await downloadPlace\(S\), d\.marker\);/);
    assert.match(dl, /carry: async \(\{ shouldStop \}\) => \{/);
    assert.match(dl, /carryLateEdits\(\{ store: S\.ctx\.store, late, rule: marker\?\.rule \|\| null/);
    for (const h of ['Added from this device', 'Already the same in the download', 'Removed on this device, still in the new library', 'Not carried over']) assert.ok(dl.includes(`H.sub('${h}')`), h);
    const app = fs.readFileSync(new URL('../src/conversionLateEdits.js', import.meta.url), 'utf8');
    assert.doesNotMatch(app, /\.(write|delete|put)\(|saveSong|deleteSong|setItem/, 'the old library is only read');
    assert.match(app, /createLocalAdapter\(\)\.items\(\{ readOnly: true \}\)/, 'the old sync fingerprints are read without giving any song a pack id');
    assert.match(fs.readFileSync(new URL('../src/packSyncLocal.js', import.meta.url), 'utf8'), /if \(readOnly\) return null;/);
});

test('a carried song.json does not gain the names its folder already says (title, artist, album); a name that differs is kept', async () => {
    const { applyLateEdits } = await import('../src/storage/lateEdits.js');
    const store = await mem();
    const mk = (extra) => ({ format: 'majestictab_song', version: 1, song: { year: 1992, ...extra }, tabs: {}, recordings: [], sync: [], removed: [], ignored: [] });
    const put = (path, doc) => store.write(path, enc.encode(JSON.stringify(doc, null, 2) + '\n'), { ifVersion: null });
    await put('Dream Theater/Images and Words/Another Day/song.json', mk({}));
    await put('Artist/Album/Plain/song.json', mk({}));
    await put('Artist/Album/Odd name/song.json', mk({}));
    const carried = (path, song) => ({ path, doc: mk(song) });
    const plan = { files: [], records: { setlists: [], pins: [], tombstones: [], recents: null }, songJson: [
        carried('Dream Theater/Images and Words/Another Day/song.json', { title: 'Another Day', artist: 'Dream Theater', album: 'Images and Words' }),
        carried('Artist/Album/Plain/song.json', { title: 'plain', artist: 'ARTIST', album: 'Album' }),
        carried('Artist/Album/Odd name/song.json', { title: 'Odd: name', artist: 'Artist', album: 'Album' }),
    ], bookJson: [], textFiles: [] };
    const before = await store.stat('Dream Theater/Images and Words/Another Day/song.json');
    const out = await applyLateEdits(store, plan, { chunks: async function* () {} });
    assert.equal(out.failed.length, 0);
    const read = async (p) => JSON.parse(dec.decode(await store.read(p))).song;
    assert.deepEqual(await read('Dream Theater/Images and Words/Another Day/song.json'), { year: 1992 });
    assert.deepEqual((await store.stat('Dream Theater/Images and Words/Another Day/song.json')).version, before.version, 'the file was not rewritten');
    assert.deepEqual(await read('Artist/Album/Plain/song.json'), { year: 1992 }, 'same names apart from case: not kept');
    assert.deepEqual(await read('Artist/Album/Odd name/song.json'), { year: 1992, title: 'Odd: name' }, 'a title that differs from its folder is kept');
});
