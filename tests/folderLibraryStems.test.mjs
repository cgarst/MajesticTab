// Run with: node --test tests/folderLibraryStems.test.mjs
// Add stems for a path song: a stem group folder with stems.json (verified writes, no deletion on failure), read back by the player as one stem recording.
// Fake IndexedDB and an injected library; the Add stems sheet itself is not importable in node (checked by source pattern).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestFolderLibrary as createFolderLibrary, readStoreViews } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { writeStemGroup } from '../src/folderLibraryWrite.js';
import { sha256 } from '../src/mpak/core/index.js';
import { pathPlayerKey, keyStorage, forgetPathContexts, pathAddStems, pathAudioFile, pathAudioList, pathCtxOf, pathWritesDone, setDeviceLocalStorage, stemsNotAdded, pathSaveAudio, commitMapping, mappingRecord } from '../src/folderLibraryPlayer.js';
import { PARTS, splittable, splitRecording } from '../src/audioSync/stemSplit.js';
import { listRecordingMeta } from '../src/audioSync/recordingMeta.js';
import { stemsOfMeta } from '../src/audioSync/stemSet.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const T = 'Band/Album/Tune';
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
const set = [
    { name: 'Tune - Guitar.flac', label: 'Guitar', instrument: 'guitar', data: u8('guitar bytes'), type: 'audio/flac', durationMs: 1000 },
    { name: 'Tune - Bass.flac', label: 'Bass', instrument: 'bass', data: u8('bass bytes'), type: 'audio/flac', durationMs: 1000 },
];

async function setup(songPath = T) {
    forgetPathContexts();
    const device = mem();
    setDeviceLocalStorage(device);
    globalThis.localStorage = mem();
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const score = await sha256(u8('score'));
    await s.write(`${songPath}/Tune.gp5`, u8('score'));
    await saveSongJson(s, songPath, { base: null, next: { ...newSongJson(), recordings: [] } });
    s.close();
    const lib = createFolderLibrary({ storage: flag(true), ...fake });
    await lib.refresh();
    globalThis.majesticFolderLibrary = lib;
    const dump = async () => { const t = createIndexedDbStore(fake); await t.open({}); const out = {}; for (const e of await t.list('')) out[e.path] = new TextDecoder().decode(await t.read(e.path)); t.close(); return out; };
    const key = pathPlayerKey({ librarySongId: songPath, tabId: score, artist: 'Band', title: 'Tune' }, lib);
    return { lib, key, dump, device };
}

test('writeStemGroup: stems.json first, then each file verified; the folder is a stem recording and song.json is untouched', async () => {
    const s = createMemoryStore(); await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('score'));
    const view = async () => (await readStoreViews(s)).views[T];
    const order = [];
    const w = s.write.bind(s); s.write = (p, ...a) => (order.push(p), w(p, ...a));
    const out = await writeStemGroup(s, await view(), { stems: set });
    assert.equal(out.ok, true);
    assert.equal(out.dir, 'Stems');
    assert.deepEqual(out.files, ['Tune - Guitar.flac', 'Tune - Bass.flac']);
    assert.equal(order[0], `${T}/Stems/stems.json`, 'stems.json is written before the audio');
    const v = await view();
    const rec = v.recordings.find((r) => r.stemGroup);
    assert.equal(rec.id, out.recordingId);
    assert.deepEqual(v.missing, []);
    assert.equal(rec.sources[0].sha256, await sha256(u8('guitar bytes')));
    assert.equal(await s.stat(`${T}/song.json`), null, 'nothing is written to song.json');
    const json = JSON.parse(new TextDecoder().decode(await s.read(`${T}/Stems/stems.json`)));
    assert.deepEqual(json.stems[1], { file: 'Tune - Bass.flac', name: 'Bass', instrument: 'bass', sha256: await sha256(u8('bass bytes')), size: 10 });
    // the same set again is the same recording; a different set gets its own folder name
    assert.deepEqual({ ...(await writeStemGroup(s, v, { stems: set })), files: null }, { ok: true, added: false, recordingId: out.recordingId, dir: 'Stems', leadFile: 'Tune - Guitar.flac', files: null });
    const other = await writeStemGroup(s, v, { stems: [{ name: 'x.flac', data: u8('different') }] });
    assert.equal(other.dir, 'Stems (2)');
});

test('a failed write deletes nothing and reports what is there: stems.json stays, the unwritten file shows as missing', async () => {
    const s = createMemoryStore(); await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('score'));
    const view0 = (await readStoreViews(s)).views[T];
    const w = s.write.bind(s); const deleted = [];
    s.write = (p, ...a) => { if (p.endsWith('Bass.flac')) throw new Error('disk full'); return w(p, ...a); };
    const d = s.delete?.bind(s); if (d) s.delete = (...a) => (deleted.push(a[0]), d(...a));
    const out = await writeStemGroup(s, view0, { stems: set });
    assert.equal(out.ok, false);
    assert.equal(out.partial, true);
    assert.deepEqual(out.written, ['Tune - Guitar.flac']);
    assert.deepEqual(out.notWritten, ['Tune - Bass.flac']);
    assert.deepEqual(deleted, []);
    assert.ok(await s.stat(`${T}/Stems/stems.json`) && await s.stat(`${T}/Stems/Tune - Guitar.flac`));
    const v1 = (await readStoreViews(s)).views[T];
    assert.deepEqual(v1.missing.map((m) => m.path), ['Stems/Tune - Bass.flac']);
    assert.equal(v1.recordings.filter((r) => r.stemGroup).length, 1, 'the half-made group still shows');
    assert.match(stemsNotAdded(out, 2), /Only 1 of 2 stems were saved\. The folder "Stems" was left as it is\./);
});

test('a file that reads back different is a verify failure, not a success', async () => {
    const s = createMemoryStore(); await s.open({ create: true });
    await s.write(`${T}/Tune.gp5`, u8('score'));
    const view0 = (await readStoreViews(s)).views[T];
    const w = s.write.bind(s);
    s.write = (p, data, ...a) => w(p, p.endsWith('.flac') ? u8('corrupt!!') : data, ...a);
    const out = await writeStemGroup(s, view0, { stems: [set[0]] });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'verify-failed');
    assert.equal(out.partial, true);
});

test('Add stems on a path song: the player gets one stem recording from the folder, picks it for both parts, and nothing goes to the old stores', async () => {
    const { lib, key, dump, device } = await setup();
    const { lead, count } = await pathAddStems(key, { stems: set });
    assert.equal(count, 2);
    const files = await dump();
    assert.ok(files[`${T}/Stems/stems.json`] && files[`${T}/Stems/Tune - Guitar.flac`] === 'guitar bytes');
    assert.equal(JSON.parse(files[`${T}/song.json`]).recordings.length, 0, 'the grouping is not in song.json');
    // the meta of the set comes from the folder, as the stem panel reads it
    const metas = listRecordingMeta(key);
    const leadMeta = metas[`local_${lead.id}`];
    assert.equal(stemsOfMeta(leadMeta).length, 2);
    assert.deepEqual(leadMeta.stems.map((s) => [s.label, s.instrument]), [['Guitar', 'guitar'], ['Bass', 'bass']]);
    const bass = Object.values(metas).find((m) => m.role === 'stem');
    assert.equal(bass.stemOf, `local_${lead.id}`);
    // the audio of each stem is read from the folder
    const audio = pathAudioList(key);
    assert.equal(audio.length, 2);
    assert.equal(new TextDecoder().decode((await pathAudioFile(audio[1].id)).data), 'bass bytes');
    // the person's pick: both parts play the set; song.json records only the pick
    keyStorage.setItem(`audio_file_${encodeURIComponent(key.toLowerCase())}_original`, lead.id);
    keyStorage.setItem(`audio_file_${encodeURIComponent(key.toLowerCase())}_backing`, lead.id);
    await pathWritesDone(key);
    const doc = JSON.parse((await dump())[`${T}/song.json`]);
    assert.equal(doc.selected.original, doc.selected.backing);
    assert.match(doc.selected.original, /^sg-Stems$/);
    assert.deepEqual(doc.recordings, []);
    // writing the meta back stores only what the folder does not give
    keyStorage.setItem(`rec_meta_${encodeURIComponent(key.toLowerCase())}`, JSON.stringify(metas));
    assert.equal([...device.m.keys()].length, 0, 'no device-local entry was made for the folder\'s own meta');
    assert.ok(lib.getSong(T).recordings.some((r) => r.stemGroup));
    assert.ok(pathCtxOf(key));
    delete globalThis.localStorage; setDeviceLocalStorage(null);
});

test('a split of a path song: the set is a stem group that names its mix, starts with the mix mapping, and the mix is not offered again', async () => {
    const { lib, key, dump } = await setup();
    const mix = await pathSaveAudio(key, { name: 'Take.mp3', type: 'audio/mpeg', data: u8('mix bytes').buffer, role: 'original' });
    const points = [{ bar: 0, occurrence: 0, pos: 0, timeMs: 100 }, { bar: 1, occurrence: 0, pos: 0, timeMs: 2100 }];
    assert.equal(commitMapping(key, { kind: 'local', audioId: mix.id }, { anchorType: 'bar', points, updatedAt: 1 }), true);
    assert.equal(splittable(key, mix.id), true);
    const env = {
        invoke: async (command) => {
            if (command === 'stem_split_run') return { device: 'cpu', frames: 2, gain: 1, stems: PARTS.map((p) => ({ name: p.source, levelDb: -20 })) };
            if (command === 'stem_split_read') return Float32Array.of(1, -1, 0.5, 0).buffer;
            return null;
        },
        listen: async () => () => {},
        decode: async () => ({ frames: 2, left: new Float32Array(2), right: new Float32Array(2) }),
        encode: (() => { let n = 0; return async () => u8(`stem ${n++}`); })(),
        getFile: pathAudioFile,
        save: async () => assert.fail('a path song saves nothing to the audio store'),
        unlink: async () => {},
        setMeta: () => assert.fail('the folder gives the meta'),
        addToFolder: pathAddStems,
    };
    const done = await splitRecording(key, mix, {}, env);
    await pathWritesDone(key);
    assert.equal(done.count, PARTS.length);
    const json = JSON.parse((await dump())[`${T}/Stems/stems.json`]);
    assert.equal(`${json.mix}`.startsWith('a-'), true);
    // software made these stems, and stems.json says so: the claim is the app's own, with the separator named and no address
    assert.ok(json.stems.length === PARTS.length && json.stems.every((e) => e.provenance?.method === 'generated' && e.provenance.tool === 'Demucs htdemucs_6s' && /^\d{4}-\d{2}-\d{2}$/.test(e.provenance.date)));
    assert.equal((await pathAudioFile(pathAudioList(key).find((a) => a.id !== mix.id).id)).provenance.method, 'generated');
    assert.equal(listRecordingMeta(key)[`local_${done.lead.id}`].splitFrom, `local_${mix.id}`);
    assert.equal(splittable(key, mix.id), false);
    forgetPathContexts();
    pathPlayerKey({ librarySongId: T, tabId: await sha256(u8('score')), artist: 'Band', title: 'Tune' }, lib);   // reopened: read from the folder, not the session
    assert.deepEqual(mappingRecord(key, { kind: 'local', audioId: done.lead.id })?.points.map((p) => p.timeMs), [100, 2100]);
    delete globalThis.localStorage; setDeviceLocalStorage(null);
});

test('Add stems that fails half way throws the add flow\'s own error and leaves the folder', async () => {
    const { lib, key, dump } = await setup();
    const real = lib.addStems.bind(lib);
    lib.addStems = async (p, req) => ({ ok: false, reason: 'disk full', dir: 'Stems', partial: true, stemsJson: true, written: ['Tune - Guitar.flac'], notWritten: ['Tune - Bass.flac'] });
    await assert.rejects(pathAddStems(key, { stems: set }), /Only 1 of 2 stems were saved/);
    lib.addStems = async () => ({ ok: false, reason: 'conflict', partial: false, written: [] });
    await assert.rejects(pathAddStems(key, { stems: set }), /The stems were not added/);
    lib.addStems = real;
    assert.equal(Object.keys(await dump()).filter((p) => p.includes('/Stems/')).length, 0);
    delete globalThis.localStorage; setDeviceLocalStorage(null);
});

test('flag off or an ordinary song key: pathAddStems answers null so the old flow runs; the sheet calls it first and keeps the old code after it', () => {
    return import('../src/folderLibraryPlayer.js').then(async (m) => {
        assert.equal(await m.pathAddStems('Band - Tune', { stems: set }), null);
        const src = readFileSync(new URL('../src/audioSync/addStems.js', import.meta.url), 'utf8');
        const guard = src.indexOf('await pathAddStems(songKey');
        assert.ok(guard > 0 && guard < src.indexOf('await saveAudioFile({'), 'the guard comes before the old saving');
        assert.match(src, /if \(inFolder\) \{[\s\S]*?return;\s*\}\n\s*for \(let i = 0; i < rows\.length; i\+\+\) \{/);
    });
});

test('Stem audioIds longer than 200 characters are preserved in recording meta and readable via pathAudioFile', async () => {
    const longPath = 'Between the Buried and Me/Colors/Foam Born (A) The Backtrack';
    const longStem = 'Between the Buried and Me - Foam Born (A) The Backtrack - Guitar';
    const { key } = await setup(longPath);
    const added = await pathAddStems(key, {
        stems: [
            { name: `${longStem} - Guitar.m4a`, type: 'audio/mp4', data: u8('guitar').buffer, label: 'Guitar', instrument: 'guitar' },
            { name: `${longStem} - Bass.m4a`, type: 'audio/mp4', data: u8('bass').buffer, label: 'Bass', instrument: 'bass' },
        ],
    });
    assert.ok(added.lead.id.length > 200);
    const meta = listRecordingMeta(key)[`local_${added.lead.id}`];
    assert.equal(meta.stems.length, 2);
    for (const s of meta.stems) {
        assert.ok(s.audioId.length > 200);
        const file = await pathAudioFile(s.audioId);
        assert.ok(file?.data?.byteLength > 0);
    }
    const follower = listRecordingMeta(key)[`local_${meta.stems[1].audioId}`];
    assert.equal(follower.stemOf, `local_${added.lead.id}`);
    delete globalThis.localStorage; setDeviceLocalStorage(null);
});

test('an audio file keeps how it came to be: in song.json, in the merged view, and on the file the player reads', async () => {
    const { key, dump } = await setup();
    const got = await pathSaveAudio(key, { name: 'Take.mp3', type: 'audio/mpeg', data: u8('mix bytes').buffer, role: 'original', provenance: { method: 'service', service: 'My provider', date: '2026-12-11', url: 'https://secret.example/a?token=1' } });
    await pathWritesDone(key);
    const rec = JSON.parse((await dump())[`${T}/song.json`]).recordings[0];
    assert.deepEqual(rec.provenance, { method: 'service', service: 'My provider', date: '2026-12-11' }, 'only the spec\'s fields, never an address');
    assert.deepEqual((await pathAudioFile(got.id)).provenance, rec.provenance);
    // a file with no claim has none: nothing is made up for audio the app did not add
    const bare = await pathSaveAudio(key, { name: 'Other.mp3', type: 'audio/mpeg', data: u8('other bytes').buffer, role: 'alternate' });
    assert.equal((await pathAudioFile(bare.id)).provenance, undefined);
    delete globalThis.localStorage; setDeviceLocalStorage(null);
});
