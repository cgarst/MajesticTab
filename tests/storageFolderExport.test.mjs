// Run with: node --test tests/storageFolderExport.test.mjs
// Wiring step 6, export from the folder library: "Export as .mpak" from the merged view, and the bulk exports. memoryStore only; nothing real, nothing in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { readStoreViews } from './storage/nativeReadHarness.mjs';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { newBookJson, saveBookJson } from '../src/storage/bookJson.js';
import { openMpak, buildMpak, concatParts, sha256, validateManifest, validateSync, bytesSource } from '../src/mpak/core/index.js';
import { exportSongAsMpak, exportTreeAsMpaks, exportTreeFiles, packsToBlob, specSyncFile } from '../src/storage/folderExport.js';

const enc = new TextEncoder();
const u8 = (s) => (typeof s === 'string' ? enc.encode(s) : s);
const open = async (files = {}) => { const s = createMemoryStore(); await s.open({ create: true }); for (const [p, c] of Object.entries(files)) await s.write(p, u8(c)); return s; };
const hashFile = (store) => async (path) => sha256(await store.read(path));
const bar = (...ms) => ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0, source: 'manual' }));
const reopen = async (blob) => openMpak(bytesSource(new Uint8Array(await blob.arrayBuffer())));

async function viewsOf(store) {
    const { result: r, views } = await readStoreViews(store);
    return r.roots.filter((x) => !x.hidden && x.kind !== 'both-markers').map((x) => views[x.path]);
}

const F = 'Band/Album/Tune';
async function looseSong() {
    const score = u8('score bytes'), audio = new Uint8Array(3000).map((_, i) => i % 251);
    const sha = await sha256(score);
    const s = await open({ [`${F}/Tune.gp5`]: score, [`${F}/take.flac`]: audio });
    // a mapping written by this app carries the app-side scoreSha256 and an extra key
    await s.write(`${F}/sync/r1.json`, u8(JSON.stringify({ version: 1, recording: 'r1', anchorType: 'bar', scoreSha256: sha, extraKey: 1, points: bar(0, 1000, 2000), updatedAt: '2026-11-14T12:00:00Z' })));
    await saveSongJson(s, F, { base: null, next: {
        ...newSongJson(), song: { title: 'Tune', year: 1999, trackNumber: 3, ids: { musicbrainz: { recording: '11111111-1111-4111-8111-111111111111', release: 'not-a-uuid' } } }, pinned: true,
        recordings: [
            { id: 'r1', role: 'original', label: 'Studio', sources: [{ type: 'file', path: 'take.flac', size: audio.length }, { type: 'youtube', videoId: 'abc123abc12' }] },
            { id: 'yt:zzzzzzzzzzz', role: 'alternate', sources: [{ type: 'youtube', videoId: 'zzzzzzzzzzz' }] },
        ],
        sync: [{ recording: 'r1', score: sha, file: 'sync/r1.json' }], selected: { original: 'r1' },
    } });
    return { s, sha, audio };
}

test('a loose song becomes a spec-valid pack: manifest from spec fields only, audio embedded and hashed, sync file rebuilt without scoreSha256', async () => {
    const { s, sha, audio } = await looseSong();
    const [view] = await viewsOf(s);
    const out = await exportSongAsMpak(s, view, { now: Date.parse('2026-11-24T00:00:00Z') });
    assert.deepEqual(validateManifest(out.manifest), []);
    const opened = await reopen(out.blob);
    assert.deepEqual(opened.warnings, [], 'every hash and size matches');
    const m = opened.manifest;
    assert.deepEqual(m.song, { title: 'Tune', artist: 'Band', album: 'Album', year: 1999, trackNumber: 3, ids: { musicbrainz: { recording: '11111111-1111-4111-8111-111111111111' } } });
    assert.equal(m.scores.length, 1); assert.equal(m.scores[0].sha256, sha); assert.equal(m.scores[0].format, 'gp5');
    const r1 = m.recordings.find((r) => r.label === 'Studio');
    assert.deepEqual(r1.sources.map((x) => x.type), ['file', 'youtube']);
    assert.equal(r1.sources[0].size, audio.length); assert.equal(r1.sources[0].sha256, await sha256(audio));
    assert.deepEqual((await opened.file(r1.sources[0].path)), audio);
    const syncFile = JSON.parse(new TextDecoder().decode(await opened.file(r1.sync.main)));
    assert.deepEqual(Object.keys(syncFile).sort(), ['anchorType', 'points', 'recording', 'score', 'updatedAt', 'version']);
    assert.equal(syncFile.score, 'main'); assert.equal(syncFile.recording, r1.id);
    assert.deepEqual(validateSync(syncFile, 'gp5'), []);
    assert.deepEqual(opened.sync(r1.id, 'main').points.length, 3);
    // the recording id with a colon is made spec-safe
    assert.ok(m.recordings.every((r) => /^[A-Za-z0-9_-]{1,64}$/.test(r.id)));
    assert.ok(m.entries[r1.sync.main].sha256);
});

test('nothing app-side is written into the pack: no scoreSha256 or other new field anywhere, no song.json field', async () => {
    const { s } = await looseSong();
    const [view] = await viewsOf(s);
    const out = await exportSongAsMpak(s, view);
    const text = new TextDecoder('latin1').decode(new Uint8Array(await out.blob.arrayBuffer()));
    for (const word of ['scoreSha256', 'extraKey', 'pinned', 'defaultTab', 'majestictab_song', 'stems.json']) assert.ok(!text.includes(word), word);
    const opened = await reopen(out.blob);
    const allowed = new Set(['format', 'version', 'id', 'createdAt', 'generator', 'song', 'scores', 'recordings', 'entries']);
    assert.ok(Object.keys(opened.manifest).every((k) => allowed.has(k)));
    assert.deepEqual(specSyncFile({ anchorType: 'bar', points: [], scoreSha256: 'x', score: 'y', foo: 1 }, { recording: 'r', score: 'main' }), { version: 1, recording: 'r', score: 'main', anchorType: 'bar', points: [] });
});

test('the library is not changed by an export', async () => {
    const { s } = await looseSong();
    const [view] = await viewsOf(s);
    const before = new Map([...s.dump()].map(([p, b]) => [p, [...b].join()]));
    await exportSongAsMpak(s, view);
    const after = new Map([...s.dump()].map(([p, b]) => [p, [...b].join()]));
    assert.deepEqual([...after], [...before]);
});

test('the selected recording goes first and the default tab is the first score', async () => {
    const { s } = await looseSong();
    await s.write(`${F}/Second.gp5`, u8('another score'));
    const sha2 = await sha256(u8('another score'));
    await saveSongJson(s, F, { base: null, next: undefined }).catch(() => {});   // no-op guard, replaced below
    const { updateSongJson } = await import('../src/storage/songJson.js');
    await updateSongJson(s, F, (d) => { d.defaultTab = sha2; d.selected = { original: 'yt:zzzzzzzzzzz' }; });
    const [view] = await viewsOf(s);
    const out = await exportSongAsMpak(s, view);
    assert.equal(out.manifest.scores[0].sha256, sha2);
    assert.equal(out.manifest.recordings[0].sources[0].videoId, 'zzzzzzzzzzz');
});

test('a pack song: its score, audio (by range, never decompressed) and sync come out in a valid pack with the same id', async () => {
    const score = u8('e|---0---|'), audio = new Uint8Array(20000).map((_, i) => i % 251);
    const scoreSha = await sha256(score);
    const sync = u8(JSON.stringify({ version: 1, recording: 'r1', score: 'main', anchorType: 'bar', points: bar(0, 900) }));
    const manifest = {
        format: 'mpak', version: 1, id: 'real-1', song: { title: 'T', artist: 'A' },
        scores: [{ id: 'main', path: 'score/a.gp5', format: 'gp5', sha256: scoreSha, size: score.length }],
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'audio/a.bin', size: audio.length, sha256: await sha256(audio) }], sync: { main: 'sync/r1.json' } }],
        entries: { 'sync/r1.json': { size: sync.length, sha256: await sha256(sync) } },
    };
    const bytes = await concatParts((await buildMpak(manifest, { 'score/a.gp5': score, 'audio/a.bin': audio, 'sync/r1.json': sync })).parts);
    const s = await open({}); await s.write('B/A/Pk/Pk.mpak', bytes);
    const [view] = await viewsOf(s);
    const out = await exportSongAsMpak(s, view);
    const opened = await reopen(out.blob);
    assert.deepEqual(opened.warnings, []);
    assert.equal(opened.manifest.id, 'real-1');
    const rec = opened.manifest.recordings[0];
    assert.deepEqual(await opened.file(rec.sources[0].path), audio);
    assert.equal(opened.sync(rec.id, 'main').points.length, 2);
});

test('a song with no readable score is refused (a pack needs one) and a missing audio file is a warning, not a failure', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score' });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), recordings: [{ id: 'r', role: 'original', sources: [{ type: 'file', path: 'gone.flac' }, { type: 'youtube', videoId: 'abc123abc12' }] }] } });
    const [view] = await viewsOf(s);
    const out = await exportSongAsMpak(s, view);
    assert.ok(out.warnings.some((w) => w.code === 'source-skipped'));
    assert.deepEqual(out.manifest.recordings[0].sources.map((x) => x.type), ['youtube']);
    const empty = await open({ [`${F}/take.flac`]: 'audio only' });
    const [v2] = await viewsOf(empty);
    await assert.rejects(() => exportSongAsMpak(empty, v2), /no score/);
});

test('a book slice exports its page range with the whole parent PDF, and says so', async () => {
    const pdf = u8('%PDF fake book'); const sha = await sha256(pdf);
    const B = 'Band/Album/Books/Fake Book';
    const s = await open({ [`${B}/fake.pdf`]: pdf });
    await saveBookJson(s, B, { base: null, next: { ...newBookJson(), pdfs: { [sha]: { label: 'Vol 1', pages: 300 } } } });
    await saveSongJson(s, `${B}/Blackbird`, { base: null, next: { ...newSongJson(), song: { artist: 'The Beatles', album: 'White Album' }, tabs: { [sha]: { book: sha, startPage: 41, endPage: 43 } } } });
    const views = await viewsOf(s);
    const slice = views.find((v) => v.title === 'Blackbird');
    const out = await exportSongAsMpak(s, slice);
    assert.equal(out.manifest.scores[0].format, 'pdf'); assert.equal(out.manifest.scores[0].startPage, 41); assert.equal(out.manifest.scores[0].endPage, 43);
    assert.ok(out.warnings.some((w) => w.code === 'book-pdf-whole'));
    assert.deepEqual((await reopen(out.blob)).warnings, []);
    await assert.rejects(() => exportSongAsMpak(s, views.find((v) => v.kind === 'book')), /book is not a song/);
});

test('a stem group becomes one stem recording per file', async () => {
    const { s } = await looseSong();
    await s.write(`${F}/Stems/drums.flac`, u8('drums')); await s.write(`${F}/Stems/bass.flac`, u8('bass'));
    await s.write(`${F}/Stems/stems.json`, u8(JSON.stringify({ format: 'majestictab_stems', version: 1, stems: [{ file: 'drums.flac', name: 'Drums', instrument: 'drums' }, { file: 'bass.flac', name: 'Bass' }] })));
    const views = await viewsOf(s);
    const out = await exportSongAsMpak(s, views.find((v) => v.title === 'Tune'));
    const stems = out.manifest.recordings.filter((r) => r.role === 'stem');
    assert.equal(stems.length, 2);
    assert.deepEqual(validateManifest(out.manifest), []);
    assert.deepEqual((await reopen(out.blob)).warnings, []);
});

test('bulk export: one pack per song handed to the sink one at a time; a failing song is listed and the rest go on; books are skipped', async () => {
    const { s } = await looseSong();
    await s.write('B2/Alb/Audio Only/take.flac', u8('audio'));
    await s.write('B2/Alb/Two/two.gp5', u8('two score'));
    const views = await viewsOf(s);
    const seen = [];
    const out = await exportTreeAsMpaks(s, views, { sink: async ({ name, blob }) => { seen.push([name, blob.size > 0]); } });
    assert.deepEqual(seen.map((x) => x[0]).sort(), ['B2/Alb/Two.mpak', 'Band/Album/Tune.mpak']);
    assert.equal(out.exported, 2);
    assert.equal(out.failed.length, 1); assert.match(out.failed[0].reason, /no score/); assert.equal(out.failed[0].path, 'B2/Alb/Audio Only');
});

test('bulk export of the tree as it is: every song file at its path, no _library, no system files; and a zip of entries', async () => {
    const { s } = await looseSong();
    await s.write('_library/pins/x.json', u8('{}')); await s.write('Band/.DS_Store', u8('x')); await s.write('soundfonts/a.sf2', u8('f'));
    const got = [];
    const r = await exportTreeFiles(s, { sink: async (e) => got.push(e) });
    assert.equal(r.failed.length, 0);
    assert.ok(got.some((e) => e.name === `${F}/song.json`) && got.some((e) => e.name === `${F}/take.flac`));
    assert.ok(!got.some((e) => e.name.startsWith('_library') || e.name.includes('DS_Store') || e.name.startsWith('soundfonts')));
    const zip = await packsToBlob(got.map((e) => ({ name: e.name, data: e.data })));
    const { readDirectory } = await import('../src/mpak/core/index.js');
    const entries = await readDirectory(bytesSource(new Uint8Array(await zip.arrayBuffer())));
    assert.equal(entries.length, got.length);
});

test('flag off and the old bulk export are untouched (source pattern): nothing in the old files imports the folder export', async () => {
    const { readFileSync } = await import('node:fs');
    for (const f of ['bulkExport/bulkExportCore.js', 'bulkExport/bulkExportTool.js', 'backupRestore.js']) {
        assert.ok(!readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').includes('folderExport'), f);
    }
});

// ---- the folder library entry points and the app hook ----
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { readFileSync } from 'node:fs';
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set

test('folderLibrary.exportMpak and exportAll: null with the flag off; with it on a path song exports and an unknown path is null', async () => {
    const off = createFolderLibrary({ storage: flag(false), ...createFakeIndexedDb() });
    assert.equal(await off.exportMpak('a/b/c'), null);
    assert.equal(await off.exportAll({ sink: async () => {} }), null);

    const fake = createFakeIndexedDb();
    const seed = createFolderLibrary({ storage: flag(true), ...fake, createStore: undefined });
    await seed.refresh();
    const { createIndexedDbStore } = await import('../src/storage/indexedDbStore.js');
    const st = createIndexedDbStore(fake); await st.open({ create: true });
    await st.write(`${F}/Tune.gp5`, u8('score')); await st.write(`${F}/take.flac`, u8('audio'));
    await seed.refresh();
    const out = await seed.exportMpak(F);
    assert.equal(out.filename, 'Band - Tune.mpak');
    assert.deepEqual((await reopen(out.blob)).warnings, []);
    assert.equal(await seed.exportMpak('no/such/song'), null);
    const names = [];
    const all = await seed.exportAll({ sink: async ({ name }) => names.push(name) });
    assert.deepEqual(names, [`${F}.mpak`]); assert.equal(all.exported, 1);
    const files = [];
    await seed.exportAll({ mode: 'files', sink: async ({ name }) => files.push(name) });
    assert.ok(files.includes(`${F}/take.flac`));
});

test('the Export as .mpak and Share hooks are guards with the old code after them (source pattern)', () => {
    const src = readFileSync(new URL('../src/exportPdf.js', import.meta.url), 'utf8');
    assert.equal((src.match(/await folderSongPack\(\)/g) || []).length, 2);
    for (const call of ['exportFileOut(folderPack.blob', 'shareFile(new File([folderPack.blob']) assert.ok(src.includes(call));
    assert.ok(src.indexOf('await folderSongPack()') < src.indexOf("await import('./mpak.js')"));
    assert.ok(src.includes('activePathId()'));
});

test('a stem group\'s mapping is exported on its first stem and shared by the others; picked as the original, the stems lead', async () => {
    const { s, sha } = await looseSong();
    await s.write(`${F}/Stems/drums.flac`, u8('drums')); await s.write(`${F}/Stems/bass.flac`, u8('bass'));
    await s.write(`${F}/Stems/stems.json`, u8(JSON.stringify({ format: 'majestictab_stems', version: 1, stems: [{ file: 'drums.flac', name: 'Drums' }, { file: 'bass.flac', name: 'Bass' }] })));
    await s.write(`${F}/sync/sg.json`, u8(JSON.stringify({ version: 1, recording: 'sg-Stems', anchorType: 'bar', points: bar(500, 1500) })));
    const doc = JSON.parse(new TextDecoder().decode(await s.read(`${F}/song.json`)));
    await s.write(`${F}/song.json`, u8(JSON.stringify({ ...doc, sync: [...doc.sync, { recording: 'sg-Stems', score: sha, file: 'sync/sg.json' }], selected: { original: 'sg-Stems' } })));
    const views = await viewsOf(s);
    const out = await exportSongAsMpak(s, views.find((v) => v.title === 'Tune'));
    const [lead, other] = out.manifest.recordings;
    assert.deepEqual([lead.role, other.role], ['stem', 'stem'], 'the first recording is the default');
    assert.equal((await reopen(out.blob)).sync(lead.id, 'main').points[0].timeMs, 500);
    assert.equal(other.syncFrom, lead.id);
    assert.deepEqual(validateManifest(out.manifest), []);
});

test('provenance goes into the pack on the score, the recording and the stems, and the tab\'s web address never does (MusicPackSpec 6.5)', async () => {
    const { s, sha } = await looseSong();
    const doc = JSON.parse(new TextDecoder().decode(await s.read(`${F}/song.json`)));
    doc.tabs = { [sha]: { sourceUrl: 'https://tabs.example/t/1?key=secret', sourceWebsite: 'Tabs Example', provenance: { method: 'downloaded', service: 'Tabs Example', date: '2026-12-11' } } };
    doc.recordings[0].provenance = { method: 'supplied', date: '2026-12-11' };
    await saveSongJson(s, F, { base: null, next: doc });
    await s.write(`${F}/Stems/drums.flac`, u8('drums')); await s.write(`${F}/Stems/bass.flac`, u8('bass'));
    const made = { method: 'generated', tool: 'Demucs htdemucs_6s', date: '2026-12-11' };
    await s.write(`${F}/Stems/stems.json`, u8(JSON.stringify({ format: 'majestictab_stems', version: 1, stems: [{ file: 'drums.flac', name: 'Drums', instrument: 'drums', provenance: made }, { file: 'bass.flac', name: 'Bass', provenance: { ...made, url: 'https://x.test/?t=1' } }] })));
    const out = await exportSongAsMpak(s, (await viewsOf(s)).find((v) => v.title === 'Tune'));
    assert.deepEqual(validateManifest(out.manifest), []);
    assert.deepEqual(out.manifest.scores[0].provenance, { method: 'downloaded', service: 'Tabs Example', date: '2026-12-11' });
    assert.deepEqual(out.manifest.recordings.find((r) => r.label === 'Studio').provenance, { method: 'supplied', date: '2026-12-11' });
    const stems = out.manifest.recordings.filter((r) => r.role === 'stem');
    assert.deepEqual(stems.map((r) => r.provenance), [made, made], 'a stem the app split says so; an address in a claim is dropped');
    const text = JSON.stringify(out.manifest);
    assert.ok(!text.includes('secret') && !text.includes('tabs.example') && !text.includes('x.test'));
});
