// Run with: node --test tests/folderLibraryPlayer.test.mjs
// Wiring step 3: the player reads and writes a path song's mappings, recordings and chosen recordings through the folder library.
// Fake IndexedDB, injected library and storage; nothing runs in a browser (the player, the sheets and the audio panel are not importable in node).
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { buildMpak, concatParts } from '../src/mpak/pack.js';
import { sha256 } from '../src/utils/sha256.js';
import { pathPlayerKey, pathAudioSource, pathAudioId, keyStorage, forgetPathContexts, pathWritesDone, pathAudioFile, pathAudioList, makePathKey, pathVideos, pathMoveVideo, pathRemoveVideo, pathRemoveAudio, setWriteFailureNotifier } from '../src/folderLibraryPlayer.js';
import { listRecordingMeta } from '../src/audioSync/recordingMeta.js';
import { loadRecord, listRecords, listOwnRecords, saveRecord, deleteRecord, loadRestorePoint } from '../src/audioSync/syncStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const P = (...ms) => ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0, source: 'manual' }));
const mapping = (points, extra = {}) => JSON.stringify({ version: 1, recording: 'yt-abc123abc12', anchorType: 'bar', points, ...extra });
const yt = { id: 'yt-abc123abc12', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] };
const T = 'Band/Album/Tune', L = 'Band/Album/Loose Tune', K = 'Band/Album/Packed';
const noPack = async () => { throw new Error('no pack'); };

// a localStorage that records every call, to prove a path song never reaches it
const spy = () => { const calls = []; const m = new Map(); globalThis.localStorage = { getItem: (k) => (calls.push(['get', k]), m.has(k) ? m.get(k) : null), setItem: (k, v) => (calls.push(['set', k]), m.set(k, v)), removeItem: (k) => (calls.push(['remove', k]), m.delete(k)) }; return calls; };

async function setup(on = true) {
    forgetPathContexts();
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const lead = await sha256(u8('lead score')), bass = await sha256(u8('bass score')), loose = await sha256(u8('loose score'));
    await s.write(`${T}/Lead/Lead.gp5`, u8('lead score'));
    await s.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 1000), { scoreSha256: lead })));
    await s.write(`${T}/Bass/Bass.gp5`, u8('bass score'));
    await s.write(`${T}/audio.mp3`, u8('fake audio bytes'));
    await saveSongJson(s, T, { base: null, next: { ...newSongJson(), defaultTab: lead, recordings: [yt, { id: 'file1', role: 'backing', sources: [{ type: 'file', path: 'audio.mp3' }] }], selected: { original: 'yt-abc123abc12' } } });
    await s.write(`${L}/Loose Tune.gp5`, u8('loose score'));
    // a pack with audio and its own mapping
    const a = u8('e|---0---|');
    const audio = new Uint8Array(300000).map((_, i) => i % 251);
    const sync = u8(JSON.stringify({ version: 1, recording: 'r1', anchorType: 'bar', points: P(0, 900) }));
    const manifest = { format: 'mpak', version: 1, id: 'real-1', song: { title: 'Packed', artist: 'Band' },
        scores: [{ id: 'main', path: 'score/a.txt', format: 'txt', sha256: await sha256(a), size: a.length }],
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'audio/a.bin', size: audio.length, sha256: await sha256(audio) }], sync: { main: 'sync/r1.json' } }],
        entries: { 'sync/r1.json': { size: sync.length, sha256: await sha256(sync) } } };
    await s.write(`${K}/Packed.mpak`, await concatParts((await buildMpak(manifest, { 'score/a.txt': a, 'audio/a.bin': audio, 'sync/r1.json': sync })).parts));
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: undefined });
    await lib.refresh();
    const dump = async () => { const t = createIndexedDbStore(fake); await t.open({}); const out = {}; for (const e of await t.list('')) out[e.path] = new TextDecoder().decode(await t.read(e.path)).slice(0, 4000); t.close(); return out; };
    const open = (path, tabId, title = 'Tune') => { globalThis.majesticFolderLibrary = lib; return pathPlayerKey({ librarySongId: path, tabId, artist: 'Band', title }, lib); };
    return { lib, lead, bass, loose, packSha: await sha256(a), dump, open, store: async () => { const t = createIndexedDbStore(fake); await t.open({}); return t; } };
}
const yMedia = { kind: 'youtube', videoId: 'abc123abc12' };

test('flag off or a non-path id: no path key, so the old code runs', () => noLibrary(async () => {
    const { lib } = await setup(false);
    assert.equal(pathPlayerKey({ librarySongId: T, tabId: 'x', artist: 'a', title: 'b' }, lib), null);
    const on = await setup(true);
    assert.equal(pathPlayerKey({ librarySongId: 'song_12_3', artist: 'a', title: 'b' }, on.lib), null);
    assert.equal(pathPlayerKey({ librarySongId: null }, on.lib), null);
    // an artist and title that hold a slash are not a path key (no mark)
    assert.equal(loadRecord('AC/DC - Thunderstruck', yMedia, { getItem: () => null, length: 0, key: () => null }), null);
}));

test('a tab folder\'s mapping is read for its own score; a mapping of another score marks the tab stale and is still used', async () => {
    const { lib, lead, dump, open, store } = await setup();
    const key = open(T, lead);
    const rec = loadRecord(key, yMedia);
    assert.equal(rec.points.length, 2);
    assert.equal(rec.points[1].barIndex, 1);
    assert.ok(!rec.mappingStale && !rec.borrowed);
    assert.deepEqual(listRecords(key).map((r) => r.media.videoId ?? r.media.kind), ['abc123abc12']);
    assert.equal(loadRestorePoint(key, yMedia), null);
    // the score changed since the mapping was made
    const t = await store();
    await t.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 1000), { scoreSha256: 'f'.repeat(64) })));
    t.close();
    await lib.refresh();
    const stale = loadRecord(key, yMedia);
    assert.equal(stale.mappingStale, true);
    assert.equal(stale.points.length, 2);
    assert.ok(await dump());
});

test('another tab reads the default tab\'s bar mapping through (borrowed), and its list marks it', async () => {
    const { bass, open } = await setup();
    const key = open(T, bass);
    const rec = loadRecord(key, yMedia);
    assert.equal(rec.borrowed, true);
    assert.equal(listOwnRecords(key).length, 0);
    assert.equal(listRecords(key).length, 1);
});

test('selected recordings reach the slots; the file recording is the backing audio', async () => {
    const { lead, open } = await setup();
    const calls = spy();
    const key = open(T, lead);
    const enc = encodeURIComponent(key.toLowerCase());
    assert.equal(keyStorage.getItem(`yt_track_${enc}_original`), 'abc123abc12');
    assert.equal(keyStorage.getItem(`yt_track_${enc}_backing`), null);
    assert.equal(keyStorage.getItem(`audio_file_${enc}_backing`), null, 'not selected: nothing chosen');
    assert.equal(pathAudioList(key).length, 1);
    assert.equal(calls.length, 0, 'localStorage never touched');
});

test('a path song never writes localStorage; any other key still goes to it', async () => {
    const { lead, open } = await setup();
    const calls = spy();
    const key = open(T, lead);
    const enc = encodeURIComponent(key.toLowerCase());
    for (const k of [`yt_track_${enc}_original`, `yt_none_${enc}_original`, `yt_pick_${enc}_backing`, `real_audio_source_${enc}_original`, `audio_file_last_${enc}`]) { keyStorage.setItem(k, 'x'); keyStorage.removeItem(k); keyStorage.getItem(k); }
    assert.equal(calls.length, 0);
    keyStorage.setItem('audio_file_plain%20key_original', 'z');
    assert.deepEqual(calls, [['set', 'audio_file_plain%20key_original']]);
});

test('read only: opening and reading change nothing in the library', async () => {
    const { lead, dump, open } = await setup();
    const before = JSON.stringify(await dump());
    const key = open(T, lead);
    loadRecord(key, yMedia); listRecords(key); keyStorage.getItem(`yt_track_${encodeURIComponent(key.toLowerCase())}_original`);
    await pathWritesDone(key);
    assert.equal(JSON.stringify(await dump()), before);
});

test('audio: a file in the song folder is read from the library; a pack\'s audio is read in place, range reads only', async () => {
    const { lib, lead, packSha, open } = await setup();
    const key = open(T, lead);
    const meta = pathAudioList(key)[0];
    const f = await pathAudioFile(meta.id);
    assert.equal(new TextDecoder().decode(new Uint8Array(f.data)), 'fake audio bytes');
    assert.equal(f.type, 'audio/mpeg');
    const pk = open(K, packSha, 'Packed');
    const pm = pathAudioList(pk)[0];
    assert.match(pm.name, /a\.bin/);
    assert.equal(pm.size, 300000, 'the list shows the size the pack records, not 0');
    let most = 0, total = 0;
    const lib2 = { ...lib, enabled: true, getSong: (p) => lib.getSong(p), readFile: (p) => lib.readFile(p), fileSource: async (p) => { const s = await lib.fileSource(p); total = s.size; return { ...s, read: async (a, b) => { most = Math.max(most, b - a); return s.read(a, b); } }; } };
    const ctxKey = pathPlayerKey({ librarySongId: K, tabId: packSha, artist: 'Band', title: 'Packed' }, lib2);
    const pf = await pathAudioFile(pathAudioList(ctxKey)[0].id);
    assert.equal(pf.data.byteLength, 300000);
    assert.equal(new Uint8Array(pf.data)[251], 0);
    assert.ok(most > 0 && most < total, 'the archive is read by ranges, never whole');
    assert.equal(await pathAudioFile('libaudio~nope|x'), null);
});

test('writes: a tab folder\'s edit goes to its own sync folder with the score hash; a borrowing tab copies on write', async () => {
    const { lib, lead, bass, dump, open } = await setup();
    const k = open(T, bass);
    const rec = saveRecord(k, yMedia, [{ barIndex: 0, occurrence: 0, pos: 0, timeMs: 0, source: 'manual' }, { barIndex: 1, occurrence: 0, pos: 0, timeMs: 777, source: 'manual' }]);
    assert.equal(rec.points.length, 2);
    assert.equal(loadRecord(k, yMedia).points[1].timeMs, 777, 'read back at once');
    assert.ok(!loadRecord(k, yMedia).borrowed);
    await pathWritesDone(k);
    const files = await dump();
    const w = JSON.parse(files[`${T}/Bass/sync/yt-abc123abc12.json`]);
    assert.equal(w.scoreSha256, bass);
    assert.equal(w.recording, 'yt-abc123abc12');
    assert.equal(w.points[1].timeMs, 777);
    assert.equal(w.points[1].bar, 1);
    assert.ok(JSON.parse(files[`${T}/Lead/sync/yt-abc123abc12.json`]).scoreSha256 === lead, 'the other tab\'s mapping is untouched');
    assert.equal(JSON.parse(files[`${T}/song.json`]).sync.length, 0, 'a tab folder\'s mapping is found by its place, not named');
    assert.equal(lib.getSong(T).recordings[0].syncs.find((x) => x.score === bass).points, 2, 'the merged view has it after the write');
});

test('writes: a loose score\'s and a pack recording\'s mapping go to the song-level sync folder and are named in song.json; the pack is untouched', async () => {
    const { lead, loose, packSha, dump, open, lib } = await setup();
    const before = await dump();
    const lk = open(L, loose, 'Loose Tune');
    assert.ok(saveRecord(lk, yMedia, [{ barIndex: 0, occurrence: 0, pos: 0, timeMs: 5, source: 'manual' }]));
    await pathWritesDone(lk);
    let files = await dump();
    assert.equal(JSON.parse(files[`${L}/sync/yt-abc123abc12.json`]).scoreSha256, loose);
    const sj = JSON.parse(files[`${L}/song.json`]);
    assert.deepEqual(sj.sync, [{ recording: 'yt-abc123abc12', score: loose, file: 'sync/yt-abc123abc12.json' }]);
    assert.deepEqual(sj.recordings.map((r) => r.id), ['yt-abc123abc12'], 'a video the song did not have becomes a recording');
    // the pack's recording: edit the in-pack mapping
    const pk = open(K, packSha, 'Packed');
    const pmedia = pathAudioList(pk)[0];
    // a pack's audio file recording has a local media id; map it
    const media = { kind: 'local', audioId: pmedia.id, name: pmedia.name, durationMs: null, fingerprint: '' };
    assert.equal(loadRecord(pk, media).points.length, 2);
    assert.ok(saveRecord(pk, media, [{ barIndex: 0, occurrence: 0, pos: 0, timeMs: 1, source: 'manual' }, { barIndex: 1, occurrence: 0, pos: 0, timeMs: 2, source: 'manual' }, { barIndex: 2, occurrence: 0, pos: 0, timeMs: 3, source: 'manual' }]));
    await pathWritesDone(pk);
    files = await dump();
    assert.equal(JSON.parse(files[`${K}/sync/r1.json`]).points.length, 3);
    assert.deepEqual(JSON.parse(files[`${K}/song.json`]).sync, [{ recording: 'r1', score: packSha, file: 'sync/r1.json' }]);
    assert.equal(files[`${K}/Packed.mpak`], before[`${K}/Packed.mpak`], 'the pack is not written');
    const rec = lib.getSong(K).recordings.find((r) => r.id === 'r1');
    assert.equal(rec.syncs[0].points, 3, 'the person\'s mapping wins over the pack\'s');
    assert.equal(lib.getSong(K).recordings.length, 1, 'no second recording for the disagreeing mapping');
    assert.ok(lead);
});

test('a recording only a pack holds is read where it is in the pack, never whole', async () => {
    const { open, lib } = await setup();
    open(K, null, 'Packed');
    const fileSource = lib.fileSource.bind(lib);
    let largest = 0;
    lib.fileSource = async (path) => {
        const source = await fileSource(path);
        return source && { ...source, read: (start, end) => { largest = Math.max(largest, end - start); return source.read(start, end); } };
    };
    const part = await pathAudioSource(pathAudioId(K, 'r1'));
    assert.equal(part.size, 300000);
    assert.deepEqual(Array.from(await part.read(1000, 1004)), [1000, 1001, 1002, 1003].map((i) => i % 251));
    assert.equal((await part.read(299990, 400000)).length, 10, 'a read stops at the end of the recording');
    assert.ok(largest < 300000, `a read of ${largest} bytes took the whole recording`);
});

test('clearing a mapping writes it empty (nothing is deleted)', async () => {
    const { lead, dump, open } = await setup();
    const k = open(T, lead);
    deleteRecord(k, yMedia);
    assert.equal(loadRecord(k, yMedia), null);
    await pathWritesDone(k);
    const files = await dump();
    assert.deepEqual(JSON.parse(files[`${T}/Lead/sync/yt-abc123abc12.json`]).points, []);
});

test('a change another writer made to the mapping file is not overwritten (ifVersion): reported, kept', async () => {
    const { lead, dump, open, store } = await setup();
    const k = open(T, lead);
    const pt = (t) => [{ barIndex: 0, occurrence: 0, pos: 0, timeMs: t, source: 'manual' }];
    saveRecord(k, yMedia, pt(10));
    await pathWritesDone(k);
    const t = await store();
    await t.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 4242), { scoreSha256: lead })));   // another device
    t.close();
    let failed = null;
    const oldNotify = setWriteFailureNotifier((message, detail) => { failed = { ...detail, message }; });
    const warn = console.warn; console.warn = () => {};
    saveRecord(k, yMedia, pt(99));
    await pathWritesDone(k);
    console.warn = warn; setWriteFailureNotifier(oldNotify);
    assert.equal(failed?.reason, 'conflict');
    assert.equal(failed?.message, 'The mapping was not saved');
    assert.equal(JSON.parse((await dump())[`${T}/Lead/sync/yt-abc123abc12.json`]).points[1].timeMs, 4242);
});

test('choosing a recording: a picked video is written to song.json selected; a default the player fills in is not', async () => {
    const { lead, dump, open } = await setup();
    spy();
    const k = open(T, lead);
    const enc = encodeURIComponent(k.toLowerCase());
    keyStorage.setItem(`yt_track_${enc}_backing`, 'zzzzzzzzzzz');   // automatic default: memory only
    await pathWritesDone(k);
    assert.equal(JSON.parse((await dump())[`${T}/song.json`]).selected.backing, undefined);
    keyStorage.setItem(`yt_track_${enc}_backing`, 'zzzzzzzzzzz');
    keyStorage.setItem(`yt_pick_${enc}_backing`, '1');   // the person picked it
    await pathWritesDone(k);
    const sj = JSON.parse((await dump())[`${T}/song.json`]);
    assert.equal(sj.selected.backing, 'yt-zzzzzzzzzzz');
    assert.ok(sj.recordings.some((r) => r.id === 'yt-zzzzzzzzzzz' && r.sources[0].videoId === 'zzzzzzzzzzz'));
    assert.equal(sj.selected.original, 'yt-abc123abc12', 'the other choice is kept');
    // removing the video clears the choice
    keyStorage.removeItem(`yt_track_${enc}_backing`);
    keyStorage.setItem(`yt_pick_${enc}_backing`, '1');
    await pathWritesDone(k);
    assert.equal(JSON.parse((await dump())[`${T}/song.json`]).selected.backing, undefined);
    // an audio file picked for a slot
    const am = pathAudioList(k)[0];
    keyStorage.setItem(`audio_file_${enc}_backing`, am.id);
    await pathWritesDone(k);
    assert.equal(JSON.parse((await dump())[`${T}/song.json`]).selected.backing, 'file1');
});

test('the Song menu lists a path song\'s scores from the merged view (read only); flag off or a non-path id gives none', async () => {
    const { pathScoreTabs } = await import('../src/folderLibraryPath.js');
    const { lib, lead, bass, packSha } = await setup(true);
    const tabs = pathScoreTabs(T, lib);
    assert.deepEqual(tabs.map((t) => t.name).sort(), ['Bass', 'Lead']);
    assert.deepEqual(tabs.map((t) => t.id).sort(), [lead, bass].sort());
    assert.equal(pathScoreTabs(K, lib)[0].id, packSha);   // a pack song's score is listed from the view as well
    assert.equal(pathScoreTabs('song_1_2', lib), null);
    await noLibrary(async () => assert.equal(pathScoreTabs(T, (await setup(false)).lib), null));   // a device that keeps no library
    const { readFileSync } = await import('node:fs');
    const menu = readFileSync(new URL('../src/utils/readerViewMenu.js', import.meta.url), 'utf8');
    assert.ok(menu.includes('pathScoreTabs(file.librarySongId)'), 'the menu reads the scores from the folder library');
});

test('adding audio to a path song writes a file in the song folder and a recordings entry with sha256 and size; it is reused, not chosen, and never a per-key record', async () => {
    const { saveAudioFile, getAudioFile, listAudioFilesForSong } = await import('../src/audioSync/audioFileStore.js');
    const calls = spy();
    const { lead, dump, open } = await setup();
    const k = open(T, lead);
    const bytes = u8('a new take');
    const meta = await saveAudioFile({ name: 'new take.mp3', type: 'audio/mpeg', data: bytes.buffer.slice(0), songKey: k, role: 'original' });
    const files = await dump();
    assert.ok(files[`${T}/new take.mp3`] === 'a new take', 'the file is in the song folder');
    const doc = JSON.parse(files[`${T}/song.json`]);
    const rec = doc.recordings.find((r) => r.sources.some((s) => s.path === 'new take.mp3'));
    assert.deepEqual(rec.sources[0], { type: 'file', path: 'new take.mp3', size: bytes.length, sha256: await sha256(bytes) });
    assert.equal(rec.role, 'original');
    assert.equal(doc.selected.original, 'yt-abc123abc12', 'the earlier choice is untouched: adding does not choose');
    assert.equal(meta.fingerprint, await sha256(bytes));
    assert.equal(new TextDecoder().decode((await getAudioFile(meta.id)).data), 'a new take');
    assert.ok((await listAudioFilesForSong(k)).some((a) => a.id === meta.id));
    const again = await saveAudioFile({ name: 'copy of take.mp3', type: 'audio/mpeg', data: bytes.buffer.slice(0), songKey: k, role: 'original' });
    assert.equal(again.id, meta.id, 'the same bytes are one recording');
    assert.equal(Object.keys(await dump()).filter((p) => p.startsWith(`${T}/`) && p.endsWith('.mp3')).length, 2);   // audio.mp3 and the new take
    assert.deepEqual(calls.filter(([, key]) => /audio|rec_meta/.test(key)), [], 'nothing reached localStorage');
    delete globalThis.localStorage;
});

test('a name already in the song folder is not overwritten', async () => {
    const { saveAudioFile } = await import('../src/audioSync/audioFileStore.js');
    spy();
    const { lead, dump, open } = await setup();
    const k = open(T, lead);
    await saveAudioFile({ name: 'audio.mp3', type: 'audio/mpeg', data: u8('other bytes').buffer.slice(0), songKey: k, role: 'backing' });
    const files = await dump();
    assert.equal(files[`${T}/audio.mp3`], 'fake audio bytes');
    assert.equal(files[`${T}/audio (2).mp3`], 'other bytes');
    delete globalThis.localStorage;
});

test('stem mutes, levels, recording meta and video history of a path song are kept on this device under one key of their own, never in the library', async () => {
    const { DEVICE_LOCAL_KEY, setDeviceLocalStorage } = await import('../src/folderLibraryPlayer.js');
    const { setMutedIds, getMutedIds, setLevel, getLevels, resetMutedIds } = await import('../src/audioSync/stemSet.js');
    const { setRecordingMeta, getRecordingMeta } = await import('../src/audioSync/recordingMeta.js');
    const { rememberVideo, listHistory } = await import('../src/audioSync/videoHistory.js');
    const calls = spy();
    const { lead, dump, open } = await setup();
    const k = open(T, lead);
    const before = JSON.stringify(await dump());
    const stems = [{ audioId: 'a1', instrument: 'guitar' }, { audioId: 'a2', instrument: 'bass' }];
    const media = { kind: 'local', audioId: 'a1', name: 'a1.mp3', fingerprint: 'f' };
    setMutedIds(k, 'original', ['a2']); setLevel(k, 'original', 'a1', 0.5);
    setRecordingMeta(k, media, { role: 'original', label: 'Mix' });
    rememberVideo(k, 'original', 'abc123abc12');
    // a new page load: the registry is empty, the song opens again
    forgetPathContexts();
    const k2 = open(T, lead);
    assert.equal(k2, k);
    assert.deepEqual(getMutedIds(k2, 'original', stems, 'guitar'), ['a2']);
    assert.deepEqual(getLevels(k2, 'original'), { a1: 0.5 });
    assert.equal(getRecordingMeta(k2, media).label, 'Mix');
    assert.deepEqual(listHistory(k2, 'original').map((h) => h.videoId), ['abc123abc12']);
    resetMutedIds(k2, 'original');
    assert.deepEqual(getMutedIds(k2, 'original', stems, 'guitar'), []);
    const keys = new Set(calls.filter(([op]) => op === 'set').map(([, key]) => key));
    assert.deepEqual([...keys], [DEVICE_LOCAL_KEY], 'only the one device-local entry is written');
    assert.equal(JSON.stringify(await dump()), before, 'song.json and the folder are untouched');
    // the key matches none of the prefixes the backup and the sweeps take (source patterns; the backup code is not importable in node)
    const { readFileSync } = await import('node:fs');
    const backup = readFileSync(new URL('../src/backupRestore.js', import.meta.url), 'utf8');
    assert.ok(!backup.includes(DEVICE_LOCAL_KEY));
    for (const prefix of ['yt_track_', 'yt_videos_', 'rec_meta_', 'audio_sync_', 'gp_tab_strings_', 'tab_downloader_', 'audio_file_']) assert.ok(!DEVICE_LOCAL_KEY.startsWith(prefix));
    setDeviceLocalStorage(null);
    delete globalThis.localStorage;
});

test('adding audio asks the role: backing and alternate are stored as given, no role is refused, and nothing is picked automatically', async () => {
    const { saveAudioFile } = await import('../src/audioSync/audioFileStore.js');
    const { AUDIO_ROLES } = await import('../src/folderLibraryPlayer.js');
    const { readFileSync } = await import('node:fs');
    spy();
    const { lead, dump, open } = await setup();
    const k = open(T, lead);
    assert.deepEqual([...AUDIO_ROLES], ['original', 'backing', 'solo', 'alternate']);
    await assert.rejects(saveAudioFile({ name: 'a.mp3', type: 'audio/mpeg', data: u8('one').buffer.slice(0), songKey: k }), /Choose what this recording is/);
    await saveAudioFile({ name: 'two.mp3', type: 'audio/mpeg', data: u8('two').buffer.slice(0), songKey: k, role: 'backing' });
    await saveAudioFile({ name: 'three.mp3', type: 'audio/mpeg', data: u8('three').buffer.slice(0), songKey: k, role: 'alternate' });
    await saveAudioFile({ name: 'four.mp3', type: 'audio/mpeg', data: u8('four').buffer.slice(0), songKey: k, role: 'surprise' }).catch(() => null);
    const files = await dump();
    const doc = JSON.parse(files[`${T}/song.json`]);
    assert.equal(doc.recordings.find((r) => r.sources[0].path === 'two.mp3').role, 'backing');
    assert.equal(doc.recordings.find((r) => r.sources[0].path === 'three.mp3').role, 'alternate');
    assert.ok(!files[`${T}/one.mp3`] && !files[`${T}/four.mp3`] && !files[`${T}/a.mp3`], 'a refused add writes nothing');
    assert.equal(doc.selected.original, 'yt-abc123abc12');
    assert.equal(doc.selected.backing, undefined, 'nothing was chosen');
    // source patterns: the sheet is asked only for a path song and not for a relink, the old call follows
    const src = readFileSync(new URL('../src/audioSync/audioFilePlayer.js', import.meta.url), 'utf8');
    // Edit sounds says what every new file is before it is added; the panel's own input only chooses a missing file again
    assert.match(src, /const role = part === 'original' \? \(alternate \? 'alternate' : 'original'\) : part;/);
    assert.match(src, /if \(file && relink\) addFile\(file, \{ relink \}\);/);
    assert.match(src, /const slot = role \? \(role === 'alternate' \? null : role\) : \(state\.currentSlot \|\| 'original'\);/);
    const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
    assert.ok(html.includes('id="soundEditModal"') && html.includes('id="soundEditBody"') && html.includes('id="soundEditModalCloseBtn"'));
    delete globalThis.localStorage;
});

test('a failed recording choice shows "The choice was not saved"; a failed mapping keeps its own message; a failed audio add throws the add flow\'s own error and shows no toast', async () => {
    const { CHOICE_NOT_SAVED } = await import('../src/folderLibraryPlayer.js');
    const { saveAudioFile } = await import('../src/audioSync/audioFileStore.js');
    spy();
    const { lib, lead, open } = await setup();
    const k = open(T, lead);
    const enc = encodeURIComponent(k.toLowerCase());
    const shown = [];
    const old = setWriteFailureNotifier((message) => shown.push(message));
    const warn = console.warn; console.warn = () => {};
    lib.setSelected = async () => { throw new Error('disk full'); };
    keyStorage.setItem(`audio_file_${enc}_backing`, pathAudioList(k)[0].id);
    await pathWritesDone(k);
    assert.deepEqual(shown, ['The choice was not saved']);
    assert.equal(CHOICE_NOT_SAVED, 'The choice was not saved');
    lib.addAudio = async () => ({ ok: false, reason: 'conflict' });
    await assert.rejects(saveAudioFile({ name: 'x.mp3', type: 'audio/mpeg', data: u8('xx').buffer.slice(0), songKey: k, role: 'original' }), /The audio file was not added/);
    assert.deepEqual(shown, ['The choice was not saved'], 'an add shows no toast of its own');
    console.warn = warn; setWriteFailureNotifier(old);
    delete globalThis.localStorage;
});

test('"Reset data" clears the device-local per-song entry with the other per-song caches (source pattern for the call site)', async () => {
    const { DEVICE_LOCAL_KEY, setDeviceLocalStorage, clearDeviceLocalEntry } = await import('../src/folderLibraryPlayer.js');
    const { readFileSync } = await import('node:fs');
    const m = new Map([[DEVICE_LOCAL_KEY, '{"stem_mutes_x":"[]"}'], ['other', '1']]);
    setDeviceLocalStorage({ getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) });
    clearDeviceLocalEntry();
    assert.equal(m.has(DEVICE_LOCAL_KEY), false);
    assert.equal(m.get('other'), '1', 'nothing else is touched');
    clearDeviceLocalEntry();   // already gone: no error
    setDeviceLocalStorage(null);
    const src = readFileSync(new URL('../src/backupRestore.js', import.meta.url), 'utf8');
    const reset = src.slice(src.indexOf('async function deleteAllAppDataHeld()'));
    assert.ok(reset.indexOf('clearDeviceLocalEntry();') > 0 && reset.indexOf('clearDeviceLocalEntry();') < reset.indexOf('await eraseDeviceData();'));
    assert.ok(!src.includes(DEVICE_LOCAL_KEY), 'the key is in no backup list');
});

// ---- Move and Remove of a video (the Sound panel) ---------------------------------------------------------------------------

const songDoc = async (dump, path = T) => JSON.parse((await dump())[`${path}/song.json`]);
const trackKeyOf = (key, part) => `yt_track_${encodeURIComponent(key.toLowerCase())}_${part}`;
const barPoints = [{ barIndex: 0, occurrence: 0, timeMs: 0, source: 'import' }, { barIndex: 1, occurrence: 0, timeMs: 1000, source: 'import' }];
const NEW = 'zzz999zzz99';
async function addMapped(open, lead, label) {
    const key = open(T, lead);
    saveRecord(key, { kind: 'youtube', videoId: NEW, ...(label ? { label } : {}) }, barPoints);
    await pathWritesDone(key);
    return key;
}

test('a new mapped video tagged as backing is saved with the backing role, an untagged one as original', async () => {
    const a = await setup();
    await addMapped(a.open, a.lead, 'feature backing');
    assert.equal((await songDoc(a.dump)).recordings.find((r) => r.id === `yt-${NEW}`).role, 'backing');
    forgetPathContexts(); await a.lib.refresh();
    assert.equal(pathVideos(a.open(T, a.lead)).find((v) => v.videoId === NEW).part, 'backing');
    const b = await setup();
    await addMapped(b.open, b.lead);
    assert.equal((await songDoc(b.dump)).recordings.find((r) => r.id === `yt-${NEW}`).role, 'original');
});

test('moving a video saves its role and the pick, without having picked it this session', async () => {
    spy();
    const { lib, lead, dump, open } = await setup();
    let key = open(T, lead);
    assert.equal((await pathMoveVideo(key, 'abc123abc12', 'original')).ok, true);
    let doc = await songDoc(dump);
    assert.equal(doc.recordings.find((r) => r.id === yt.id).role, 'backing');
    assert.deepEqual(doc.selected, { backing: yt.id });
    forgetPathContexts(); await lib.refresh(); key = open(T, lead);
    assert.equal(keyStorage.getItem(trackKeyOf(key, 'original')), null);
    assert.equal(keyStorage.getItem(trackKeyOf(key, 'backing')), 'abc123abc12');
    assert.equal(loadRecord(key, yMedia).points.length, 2);   // the mapping went with it
    assert.equal((await pathMoveVideo(key, 'abc123abc12', 'backing')).ok, true);
    doc = await songDoc(dump);
    assert.equal(doc.recordings.find((r) => r.id === yt.id).role, 'alternate');
    assert.deepEqual(doc.selected, { original: yt.id });
});

test('removing a video takes the recording, its pick and its mapping files out of the song', async () => {
    spy();
    const { lib, lead, dump, open } = await setup();
    let key = await addMapped(open, lead, 'feature backing');
    assert.equal((await pathRemoveVideo(key, NEW, 'backing')).ok, true);
    const files = await dump();
    assert.ok(!Object.keys(files).some((p) => p.includes(NEW)));
    assert.ok(!files[`${T}/song.json`].includes(NEW));
    forgetPathContexts(); await lib.refresh(); key = open(T, lead);
    assert.ok(!pathVideos(key).some((v) => v.videoId === NEW));
    assert.equal((await pathRemoveVideo(key, 'abc123abc12', 'original')).ok, true);
    assert.deepEqual((await songDoc(dump)).selected ?? {}, {});
    assert.equal(loadRecord(open(T, lead), yMedia), null);
});

test('removing one of two listings keeps the video in the other part', async () => {
    spy();
    const { lead, dump, open } = await setup();
    const key = open(T, lead);
    keyStorage.setItem(trackKeyOf(key, 'backing'), 'abc123abc12');
    keyStorage.setItem(`yt_pick_${encodeURIComponent(key.toLowerCase())}_backing`, '1');
    await pathWritesDone(key);
    assert.equal((await songDoc(dump)).selected.backing, yt.id);
    assert.equal((await pathRemoveVideo(key, 'abc123abc12', 'original')).ok, true);
    const doc = await songDoc(dump);
    assert.deepEqual(doc.selected, { backing: yt.id });
    assert.equal(doc.recordings.find((r) => r.id === yt.id).role, 'backing');
});

for (const stemsFirst of [true, false]) for (const backing of [true, false]) test(`a song kept as a pack with stems ${stemsFirst ? 'before' : 'after'} its full mix${backing ? ' and a backing' : ''}: the first recording plays until song.json picks one`, async () => {
    forgetPathContexts();
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const P2 = 'Band/Album/Ordered';
    const score = u8('e|---0---|');
    const files = { 'score/a.txt': score };
    const entries = {};
    const recording = async (id, role, n) => {
        const data = new Uint8Array(n).fill(n % 251);
        files[`audio/${id}.bin`] = data;
        return { id, role, label: id, sources: [{ type: 'file', path: `audio/${id}.bin`, size: n, sha256: await sha256(data) }] };
    };
    const stems = [{ ...await recording('guitar', 'stem', 300), stem: { instrument: 'guitar' } }, { ...await recording('other', 'stem', 400), stem: { instrument: 'other' } }];
    const sync = u8(JSON.stringify({ version: 1, recording: 'guitar', anchorType: 'bar', points: P(600, 900) }));
    files['sync/guitar.json'] = sync; entries['sync/guitar.json'] = { size: sync.length, sha256: await sha256(sync) };
    stems[0].sync = { main: 'sync/guitar.json' }; stems[1].syncFrom = 'guitar';
    const mix = await recording('mix', 'original', 500);
    const recordings = [...(stemsFirst ? [...stems, mix] : [mix, ...stems]), ...(backing ? [await recording('backing', 'backing', 600)] : [])];
    const manifest = { format: 'mpak', version: 1, id: 'real-2', song: { title: 'Ordered', artist: 'Band' }, scores: [{ id: 'main', path: 'score/a.txt', format: 'txt', sha256: await sha256(score), size: score.length }], recordings, entries };
    await s.write(`${P2}/Ordered.mpak`, await concatParts((await buildMpak(manifest, files)).parts));
    s.close();
    const lib = createFolderLibrary({ storage: flag(true), ...fake });
    await lib.refresh();
    globalThis.majesticFolderLibrary = lib;
    const key = pathPlayerKey({ librarySongId: P2, tabId: await sha256(score), artist: 'Band', title: 'Ordered' }, lib);
    const k = encodeURIComponent(key.toLowerCase());
    const slot = (name) => keyStorage.getItem(`audio_file_${k}_${name}`);
    const named = Object.fromEntries(pathAudioList(key).map((f) => [f.id, f.name]));
    const metas = listRecordingMeta(key, keyStorage);
    const set = Object.entries(metas).find(([, m]) => m.stems);
    if (stemsFirst) {
        assert.equal(`local_${slot('original')}`, set[0], 'the Original is the set, led by the stem with the points');
        assert.deepEqual(set[1].stems.map((x) => x.label), ['guitar', 'other']);
        assert.equal(loadRecord(key, { kind: 'local', audioId: slot('original') }).points[0].timeMs, 600);
        assert.equal(slot('backing'), slot('original'), `the set without its guitar is the Backing${backing ? ', over the pack\'s own' : ''}: ${JSON.stringify(named)}`);
    } else {
        assert.equal(set, undefined);
        assert.equal(slot('original'), null, 'nothing is picked for a pack that opens with its mix, as before');
    }
});

test('removing an audio file takes its recording out of song.json and deletes the file; a pack\'s audio is refused', async () => {
    const { lead, packSha, dump, open } = await setup();
    const key = open(T, lead);
    const [file] = pathAudioList(key);
    const out = await pathRemoveAudio(key, file.id);
    assert.equal(out.ok, true);
    assert.deepEqual(pathAudioList(key), []);
    const files = await dump();
    assert.ok(!(`${T}/audio.mp3` in files));
    assert.deepEqual(JSON.parse(files[`${T}/song.json`]).recordings.map((r) => r.id), ['yt-abc123abc12']);
    const packed = open(K, packSha, 'Packed');
    const [inPack] = pathAudioList(packed);
    assert.equal((await pathRemoveAudio(packed, inPack.id)).reason, 'in-pack');
    assert.equal(pathAudioList(packed).length, 1);
});

test('two song.json recordings that list the same files are one row, and removing it takes both entries and both files', async () => {
    const { lib, lead, dump, open, store } = await setup();
    const src = (path) => ({ type: 'file', path });
    const t = await store();
    await t.write(`${T}/audio.opus`, u8('fake opus bytes'));
    const doc = JSON.parse(new TextDecoder().decode(await t.read(`${T}/song.json`)));
    doc.recordings = [yt, { id: 'audio-1', role: 'alternate', sources: [src('audio.mp3'), src('audio.opus')] }, { id: 'audio-2', role: 'backing', sources: [src('audio.opus'), src('audio.mp3')] }];
    await t.write(`${T}/song.json`, u8(JSON.stringify(doc)));
    t.close();
    await lib.refresh();
    const key = open(T, lead);
    assert.equal(pathAudioList(key).length, 1);
    assert.equal((await pathRemoveAudio(key, pathAudioList(key)[0].id)).ok, true);
    assert.deepEqual(pathAudioList(key), []);
    const files = await dump();
    assert.ok(!(`${T}/audio.mp3` in files) && !(`${T}/audio.opus` in files));
    assert.deepEqual(JSON.parse(files[`${T}/song.json`]).recordings.map((r) => r.id), ['yt-abc123abc12']);
});
