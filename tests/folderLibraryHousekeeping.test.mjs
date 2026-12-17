// Run with: node --test tests/folderLibraryHousekeeping.test.mjs
// Wiring step 5: Manage files and Needs attention for a path song, over the flag-gated IndexedDB library (fake IndexedDB). Reads, assign, stem set, ignore, relink,
// keep, move Unfiled and the two-step delete. The dialogs themselves are not importable in node (source-pattern tests in folderLibraryHousekeepingUi.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson, readSongJson } from '../src/storage/songJson.js';
import { readIgnored } from '../src/storage/libraryRecords.js';
import { sha256 } from '../src/mpak/core/index.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const T = 'Band/Album/Tune';

async function setup({ files = {}, doc = null } = {}) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const all = {
        [`${T}/Tune.gp5`]: 'score', [`${T}/Tune.flac`]: 'main audio', [`${T}/Tune backing.flac`]: 'backing audio', [`${T}/photo.jpg`]: 'jpg',
        'Band/Album/loose take.flac': 'loose audio', 'Band/Album/cover.jpg': 'cover', ...files,
    };
    for (const [p, v] of Object.entries(all)) await s.write(p, u8(v));
    if (doc) await saveSongJson(s, T, { base: null, next: { ...newSongJson(), ...doc } });
    s.close();
    const lib = createFolderLibrary({ storage: flag(true), ...fake });
    await lib.refresh();
    const peek = async () => { const t = createIndexedDbStore(fake); await t.open({}); const out = {}; for (const e of await t.list('')) out[e.path] = e; return { t, out }; };
    return { lib, fake, peek };
}

test('flag off: every housekeeping call is null and nothing is opened', async () => {
    const lib = createFolderLibrary({ storage: flag(false), indexedDB: { open() { throw new Error('opened'); } } });
    assert.equal(lib.manage(T), null);
    assert.equal(await lib.upkeep(), null);
    assert.equal(await lib.housekeep('assign', T, { rel: 'a.flac', role: 'original' }), null);
    assert.equal(lib.snapshot(), null);
});

test('manage: unmapped audio with suggestions, other files, and the Unfiled files beside the song', async () => {
    const { lib } = await setup();
    const m = lib.manage(T);
    assert.deepEqual(m.unmapped.audio.map((a) => a.rel).sort(), ['Tune backing.flac', 'Tune.flac']);
    assert.ok(m.unmapped.audio.find((a) => a.rel === 'Tune backing.flac').suggestions.some((x) => x.roles.includes('backing')), 'the name says backing');
    assert.deepEqual(m.unmapped.other.map((o) => o.rel), ['photo.jpg']);
    assert.ok(m.unfiled.some((u) => u.name === 'loose take.flac'));
    assert.equal(lib.manage('No/Such'), null);
});

test('assign: the person picks the role; the file is hashed, written to song.json and chosen; the tree is read again', async () => {
    const { lib, peek } = await setup();
    const out = await lib.housekeep('assign', T, { rel: 'Tune backing.flac', role: 'backing' });
    assert.equal(out.ok, true);
    const { t } = await peek();
    const doc = (await readSongJson(t, T)).doc;
    assert.equal(doc.recordings.length, 1);
    assert.equal(doc.recordings[0].role, 'backing');
    assert.deepEqual(doc.recordings[0].sources[0], { type: 'file', path: 'Tune backing.flac', size: 13, sha256: await sha256(u8('backing audio')) });
    assert.equal(doc.selected.backing, doc.recordings[0].id);
    assert.deepEqual(lib.manage(T).unmapped.audio.map((a) => a.rel), ['Tune.flac'], 'it is mapped now');
    assert.equal(lib.getSong(T).recordings.length, 1);
});

test('assign: no role, an unknown file, the same audio twice and a book folder are refused and nothing is written', async () => {
    const { lib, peek } = await setup({ files: { [`${T}/Copy of main.flac`]: 'main audio' } });
    assert.equal((await lib.housekeep('assign', T, { rel: 'Tune.flac', role: undefined })).reason, 'plan');
    assert.equal((await lib.housekeep('assign', T, { rel: 'nope.flac', role: 'original' })).reason, 'not-unmapped');
    assert.equal((await lib.housekeep('assign', T, { rel: 'Tune.flac', role: 'original' })).ok, true);
    const twice = await lib.housekeep('assign', T, { rel: 'Copy of main.flac', role: 'alternate' });
    assert.equal(twice.ok, false);
    assert.ok(twice.problems.includes('same-audio-already-mapped'));
    const { t } = await peek();
    assert.equal((await readSongJson(t, T)).doc.recordings.length, 1);
});

test('assign: a song.json changed elsewhere since the song opened is merged, not replaced', async () => {
    const { lib, peek } = await setup({ doc: { recordings: [{ id: 'yt-aaaaaaaaaaa', role: 'alternate', sources: [{ type: 'youtube', videoId: 'aaaaaaaaaaa' }] }] } });
    await lib.noteOpened(T);
    const { t } = await peek();
    const cur = await readSongJson(t, T);
    await saveSongJson(t, T, { base: cur.doc, baseVersion: cur.version, next: { ...cur.doc, recordings: [...cur.doc.recordings, { id: 'yt-bbbbbbbbbbb', role: 'alternate', sources: [{ type: 'youtube', videoId: 'bbbbbbbbbbb' }] }] } });
    assert.equal((await lib.housekeep('assign', T, { rel: 'Tune.flac', role: 'original' })).ok, true);
    const ids = (await readSongJson(t, T)).doc.recordings.map((r) => r.id);
    assert.ok(ids.includes('yt-aaaaaaaaaaa') && ids.includes('yt-bbbbbbbbbbb') && ids.length === 3);
});

test('ignore: recorded in song.json, the file stays and is not offered again', async () => {
    const { lib, peek } = await setup();
    assert.equal((await lib.housekeep('ignore', T, { rel: 'Tune.flac' })).ok, true);
    const { t, out } = await peek();
    assert.deepEqual((await readSongJson(t, T)).doc.ignored, ['Tune.flac']);
    assert.ok(out[`${T}/Tune.flac`], 'the file is still there');
    assert.deepEqual(lib.manage(T).unmapped.audio.map((a) => a.rel), ['Tune backing.flac']);
});

test('stem set: needs the confirmation and two files; the files are moved into a stem group folder with stems.json and become one stem recording', async () => {
    const { lib, peek } = await setup({ files: { [`${T}/Tune - drums.flac`]: 'drum bytes', [`${T}/Tune - bass.flac`]: 'bass bytes' } });
    const req = { rels: ['Tune - drums.flac', 'Tune - bass.flac'] };
    assert.equal((await lib.housekeep('stemSet', T, req)).reason, 'not-confirmed');
    assert.equal((await lib.housekeep('stemSet', T, { rels: ['Tune - drums.flac'], confirmed: true })).reason, 'needs-two-files');
    const out = await lib.housekeep('stemSet', T, { ...req, confirmed: true });
    assert.equal(out.ok, true);
    const { out: files } = await peek();
    assert.ok(files[`${T}/Stems/stems.json`] && files[`${T}/Stems/Tune - drums.flac`] && files[`${T}/Stems/Tune - bass.flac`]);
    assert.equal(files[`${T}/Tune - drums.flac`], undefined, 'moved, not copied');
    const rec = lib.getSong(T).recordings.find((r) => r.role === 'stem');
    assert.ok(rec && rec.stems.length === 2);
    assert.ok(JSON.stringify(rec.stems).includes('drums'), JSON.stringify(rec.stems));
});

test('stem set: a move that fails stops, reports what moved and what did not, and deletes nothing more', async () => {
    const ms = createMemoryStore(); await ms.open({ create: true });
    for (const [p, v] of Object.entries({ [`${T}/Tune.gp5`]: 'score', [`${T}/a drums.flac`]: 'aaa', [`${T}/b bass.flac`]: 'bbb' })) await ms.write(p, u8(v));
    const mv = ms.move.bind(ms);   // the store's own move (or the copy, verify, delete fallback) fails for the second file
    ms.move = async (from, to, o) => { if (from.endsWith('b bass.flac')) throw new Error('disk error'); return mv(from, to, o); };
    const lib = createFolderLibrary({ storage: flag(true), createStore: () => ms, indexedDB: createFakeIndexedDb().indexedDB, cacheName: 'c1' });
    await lib.refresh();
    const out = await lib.housekeep('stemSet', T, { rels: ['a drums.flac', 'b bass.flac'], confirmed: true });
    assert.equal(out.ok, false);
    assert.deepEqual(out.moved, ['a drums.flac']);
    assert.deepEqual(out.notMoved, ['b bass.flac']);
    assert.ok(await ms.stat(`${T}/b bass.flac`), 'the original that did not move is still there');
    assert.equal(await ms.stat(`${T}/a drums.flac`), null);
});

const DOC = (rec) => ({ recordings: [rec] });
const missingRec = (size, sha = 'a'.repeat(64)) => ({ id: 'original-aaaaaaaa', role: 'original', sources: [{ type: 'file', path: 'Old name.flac', size, sha256: sha }] });

test('relink: a missing entry is relinked to the same-size file in the folder (only song.json changes, the recorded hash stays)', async () => {
    const { lib, peek } = await setup({ doc: DOC(missingRec(10)) });   // "main audio" is 10 bytes
    const m = lib.manage(T);
    assert.equal(m.unmapped.missing.length, 1);
    const cand = m.unmapped.missing[0].relink.find((c) => c.rel === 'Tune.flac');
    assert.ok(cand && cand.needsMove === false);
    const out = await lib.housekeep('relink', T, { recordingId: 'original-aaaaaaaa', from: 'Old name.flac', to: { path: cand.path, size: cand.size } });
    assert.equal(out.ok, true);
    const { t, out: files } = await peek();
    const src = (await readSongJson(t, T)).doc.recordings[0].sources[0];
    assert.equal(src.path, 'Tune.flac');
    assert.equal(src.sha256, 'a'.repeat(64));
    assert.ok(files[`${T}/Tune.flac`]);
    assert.equal(lib.manage(T).unmapped.missing.length, 0);
});

test('relink: a file of another size is refused; an Unfiled candidate needs the confirmation, then is moved in verified and relinked', async () => {
    const { lib, peek } = await setup({ doc: DOC(missingRec(11)) });   // "loose audio" is 11 bytes
    const m = lib.manage(T);
    const cand = m.unmapped.missing[0].relink.find((c) => c.where === 'unfiled');
    assert.ok(cand);
    const bad = await lib.housekeep('relink', T, { recordingId: 'original-aaaaaaaa', from: 'Old name.flac', to: { path: `${T}/Tune.flac`, size: 10 } });
    assert.equal(bad.reason, 'plan');
    const req = { recordingId: 'original-aaaaaaaa', from: 'Old name.flac', to: { path: cand.path, size: cand.size, unfiled: true } };
    assert.equal((await lib.housekeep('relink', T, req)).reason, 'not-confirmed');
    assert.ok((await peek()).out['Band/Album/loose take.flac'], 'nothing moved before the confirmation');
    assert.equal((await lib.housekeep('relink', T, { ...req, confirmed: true })).ok, true);
    const { t, out } = await peek();
    assert.equal(out['Band/Album/loose take.flac'], undefined);
    assert.ok(out[`${T}/loose take.flac`]);
    assert.equal((await readSongJson(t, T)).doc.recordings[0].sources[0].path, 'loose take.flac');
});

test('move Unfiled: nothing moves without the confirmation; then the file goes into the song folder, verified', async () => {
    const { lib, peek } = await setup();
    const req = { files: ['Band/Album/loose take.flac'], folder: T };
    assert.equal((await lib.housekeep('moveUnfiled', null, req)).reason, 'not-confirmed');
    assert.ok((await peek()).out['Band/Album/loose take.flac']);
    const out = await lib.housekeep('moveUnfiled', null, { ...req, confirmed: true });
    assert.equal(out.ok, true);
    assert.ok((await peek()).out[`${T}/loose take.flac`]);
    assert.ok(lib.manage(T).unmapped.audio.some((a) => a.rel === 'loose take.flac'), 'it is unmapped audio of the song now');
    assert.equal((await lib.housekeep('moveUnfiled', null, { files: ['Band/Album/nothing.flac'], folder: T, confirmed: true })).reason, 'plan');
});

test('keep: a song-level file goes into song.json ignored; a file above song level is recorded in _library/ignored and no longer listed', async () => {
    const { lib, peek } = await setup();
    let up = await lib.upkeep();
    const photo = up.rows.find((r) => r.path === `${T}/photo.jpg`);
    const cover = up.rows.find((r) => r.path === 'Band/Album/cover.jpg');
    assert.ok(photo && cover);
    assert.equal((await lib.housekeep('keepRow', null, { row: photo, action: photo.actions.find((a) => a.action === 'keep') })).ok, true);
    assert.equal((await lib.housekeep('keepRow', null, { row: cover, action: cover.actions.find((a) => a.action === 'keep') })).ok, true);
    const { t, out } = await peek();
    assert.deepEqual((await readSongJson(t, T)).doc.ignored, ['photo.jpg']);
    assert.deepEqual((await readIgnored(t)).items, [{ path: 'Band/Album/cover.jpg', size: 5 }]);
    assert.ok(out['Band/Album/cover.jpg'] && out[`${T}/photo.jpg`], 'Keep deletes nothing');
    up = await lib.upkeep();
    assert.ok(!up.rows.some((r) => r.path === 'Band/Album/cover.jpg' || r.path === `${T}/photo.jpg`));
});

test('delete: refused without the confirmation, for a path the scan does not offer, and for a pack; a confirmed offered file is deleted', async () => {
    const { lib, peek } = await setup({ files: { 'Band/Album/Broken/Broken.mpak': 'not a zip' } });
    const up = await lib.upkeep();
    assert.ok(up.rows.some((r) => r.path === `${T}/photo.jpg`));
    assert.equal((await lib.housekeep('delete', null, { paths: [`${T}/photo.jpg`] })).reason, 'not-confirmed');
    assert.ok((await peek()).out[`${T}/photo.jpg`]);
    assert.equal((await lib.housekeep('delete', null, { paths: [`${T}/Tune.gp5`], confirmed: true })).reason, 'not-offered', 'a score is never deletable');
    assert.equal((await lib.housekeep('delete', null, { paths: ['Band/Album/Broken/Broken.mpak'], confirmed: true })).reason, 'pack-never-deleted');
    assert.ok((await peek()).out['Band/Album/Broken/Broken.mpak'], 'a damaged pack is never deleted');
    const del = await lib.housekeep('delete', null, { paths: [`${T}/photo.jpg`], confirmed: true });
    assert.equal(del.ok, true);
    assert.equal((await peek()).out[`${T}/photo.jpg`], undefined);
});

test('delete: a file that changed since the scan is kept and reported', async () => {
    const { lib, peek } = await setup();
    await lib.upkeep();
    const { t } = await peek();
    await t.write(`${T}/photo.jpg`, u8('changed bytes'));
    const out = await lib.housekeep('delete', null, { paths: [`${T}/photo.jpg`], confirmed: true });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'changed');
    assert.deepEqual(out.kept, [`${T}/photo.jpg`]);
    assert.ok((await peek()).out[`${T}/photo.jpg`]);
});

test('upkeep: lists the whole tree and the Unfiled files with suggested songs, and leaves out what was kept', async () => {
    const { lib } = await setup({ files: { 'Band/Album/Tune extra.flac': 'x' } });
    const up = await lib.upkeep();
    assert.ok(up.unfiled.some((u) => u.name === 'Tune extra.flac' && u.suggestedSongs.some((s) => s.song === T)));
    assert.ok(up.counts.total >= 3);
    assert.ok(up.rows.every((r) => r.actions.length >= 0));
});

test('remove a recording the person added: song.json entry, picks and mapping entries go, then its file and mapping file; a recording the merge shows once goes as one', async () => {
    const pts = JSON.stringify({ version: 1, recording: 'a-main', anchorType: 'bar', points: [{ timeMs: 0, bar: 0 }, { timeMs: 900, bar: 1 }] });
    const { lib, peek } = await setup({
        files: { [`${T}/sync/a-main.json`]: pts },
        doc: {
            recordings: [
                { id: 'a-main', role: 'original', sources: [{ type: 'file', path: 'Tune.flac' }] },
                { id: 'a-alt', role: 'alternate', sources: [{ type: 'file', path: 'Tune backing.flac' }] },
                { id: 'a-same', role: 'alternate', sources: [{ type: 'file', path: 'Tune backing.flac' }, { type: 'youtube', videoId: 'abcdefghijk' }] },
            ],
            selected: { original: 'a-main' },
            sync: [{ recording: 'a-main', score: null, file: 'sync/a-main.json' }],
        },
    });
    const sec = (await import('../src/pathFilesModel.js')).songSections(lib.manage(T), []).find((s) => s.key === 'recordings');
    // a-alt and a-same name the same audio file, so the merge shows them as one recording (one row)
    assert.deepEqual(sec.rows.map((r) => r.id).sort(), ['rec:a-alt', 'rec:a-main']);
    assert.equal((await lib.housekeep('removeRecording', T, { recordingId: 'a-main' })).reason, 'not-confirmed');
    const out = await lib.housekeep('removeRecording', T, { recordingId: 'a-main', confirmed: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    const { t, out: files } = await peek();
    assert.ok(!files[`${T}/Tune.flac`], 'its audio file is gone');
    assert.ok(!files[`${T}/sync/a-main.json`], 'its mapping file is gone');
    const { doc } = await readSongJson(t, T);
    assert.ok(!doc.recordings.some((r) => r.id === 'a-main'));
    assert.deepEqual(doc.sync, []);
    assert.equal(doc.selected?.original, undefined, 'the pick that named it is cleared');
    t.close();
    // the merged recording goes as one: both song.json entries that named its file, and the file
    const both = await lib.housekeep('removeRecording', T, { recordingId: 'a-alt', confirmed: true });
    assert.equal(both.ok, true);
    const after = await peek();
    assert.ok(!after.out[`${T}/Tune backing.flac`]);
    assert.deepEqual((await readSongJson(after.t, T)).doc.recordings, []);
    after.t.close();
    assert.equal((await lib.housekeep('removeRecording', T, { recordingId: 'nope', confirmed: true })).reason, 'unknown-recording');
});

test('a stem set kept as one song.json recording per stem shows as one row and is removed together, with its files', async () => {
    const { lib, peek } = await setup({
        files: { [`${T}/drums.flac`]: 'd', [`${T}/bass.flac`]: 'b' },
        doc: {
            recordings: [
                { id: 'a-main', role: 'original', label: 'Main take', sources: [{ type: 'file', path: 'Tune.flac' }] },
                { id: 's-drums', role: 'stem', label: 'Drums', sources: [{ type: 'file', path: 'drums.flac' }], stem: { instrument: 'drums' } },
                { id: 's-bass', role: 'stem', label: 'Bass', sources: [{ type: 'file', path: 'bass.flac' }], stem: { instrument: 'bass' } },
            ],
            selected: { original: 'a-main' },
        },
    });
    const sec = (await import('../src/pathFilesModel.js')).songSections(lib.manage(T), []).find((s) => s.key === 'recordings');
    const stems = sec.rows.find((r) => r.id === 'stems');
    assert.ok(stems, 'one stem set row');
    assert.equal(sec.rows.length, 2);
    assert.equal(sec.rows.find((r) => r.id === 'rec:a-main').name, 'Main take.flac', 'a labelled recording shows its file extension');
    assert.match(stems.notes[0], /drums\.flac/);
    assert.deepEqual([...stems.acts[0].data.recordings].sort(), ['s-bass', 's-drums']);
    const out = await lib.housekeep('removeRecording', T, { recordingIds: stems.acts[0].data.recordings, confirmed: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    const { t, out: files } = await peek();
    assert.ok(!files[`${T}/drums.flac`] && !files[`${T}/bass.flac`], 'the stem files are gone');
    assert.ok(files[`${T}/Tune.flac`], 'the other recording keeps its file');
    assert.deepEqual((await readSongJson(t, T)).doc.recordings.map((r) => r.id), ['a-main']);
    t.close();
});

test('remove a missing entry: the source goes; a recording left with none goes with its picks; only a listed missing entry can be removed', async () => {
    const { lib, peek } = await setup({
        doc: {
            recordings: [
                { id: 'a-gone', role: 'original', sources: [{ type: 'file', path: 'gone.flac', size: 10 }] },
                { id: 'a-two', role: 'alternate', sources: [{ type: 'file', path: 'gone too.flac', size: 11 }, { type: 'file', path: 'Tune.flac' }] },
            ],
            selected: { original: 'a-gone' },
        },
    });
    const m = lib.manage(T);
    const sec = (await import('../src/pathFilesModel.js')).songSections(m, []).find((s) => s.key === 'missing');
    assert.ok(sec.rows.some((r) => r.acts.some((a) => a.act === 'remove-missing')), 'offered when nothing can be relinked');
    assert.equal((await lib.housekeep('removeMissing', T, { recordingId: 'a-gone', path: 'Tune.flac', confirmed: true })).reason, 'not-missing');
    assert.equal((await lib.housekeep('removeMissing', T, { recordingId: 'a-gone', path: 'gone.flac', confirmed: true })).ok, true);
    assert.equal((await lib.housekeep('removeMissing', T, { recordingId: 'a-two', path: 'gone too.flac', confirmed: true })).ok, true);
    const { t } = await peek();
    const { doc } = await readSongJson(t, T);
    assert.deepEqual(doc.recordings.map((r) => [r.id, r.sources.map((s) => s.path)]), [['a-two', ['Tune.flac']]]);
    assert.equal(doc.selected?.original, undefined);
    t.close();
});

test('remove a missing mapping file: only its song.json entry goes, and only while the file is not there', async () => {
    const { lib, peek } = await setup({
        doc: {
            recordings: [{ id: 'a-main', role: 'original', sources: [{ type: 'file', path: 'Tune.flac' }] }],
            sync: [{ recording: 'a-main', score: 'x', file: 'sync/gone.json' }],
        },
    });
    const sec = (await import('../src/pathFilesModel.js')).songSections(lib.manage(T), []).find((s) => s.key === 'missing');
    assert.deepEqual(sec.rows[0].acts.map((a) => [a.act, a.data.file]), [['remove-missing-sync', 'sync/gone.json']]);
    assert.equal((await lib.housekeep('removeMissingSync', T, { file: 'sync/gone.json' })).reason, 'not-confirmed');
    assert.equal((await lib.housekeep('removeMissingSync', T, { file: 'sync/other.json', confirmed: true })).reason, 'not-missing');
    assert.equal((await lib.housekeep('removeMissingSync', T, { file: 'sync/gone.json', confirmed: true })).ok, true);
    const { t } = await peek();
    const { doc } = await readSongJson(t, T);
    assert.deepEqual(doc.sync || [], []);
    assert.deepEqual(doc.recordings.map((r) => r.id), ['a-main']);
    assert.equal(lib.manage(T).unmapped.missingSync.length, 0);
    t.close();
});

test('Needs attention: deletable files can be ticked and deleted together with one confirm', async () => {
    const { lib, peek } = await setup({ files: { 'Band/Album/a.part': 'x', 'Band/Album/b (conflicted copy).txt': 'y' } });
    const model = await import('../src/pathFilesModel.js');
    const secs = model.attentionSections(await lib.upkeep());
    const files = secs.find((s) => s.key === 'files');
    const ticks = files.rows.filter((r) => r.select);
    assert.ok(files.bulkDelete && ticks.length >= 2, JSON.stringify(files.rows.map((r) => r.name)));
    const html = model.sectionsHtml(secs, { selected: new Set(ticks.map((r) => r.selectKey)) });
    assert.match(html, /data-act="bulk-delete">Delete selected</);
    const paths = ticks.flatMap((r) => r.paths);
    const out = await lib.housekeep('delete', null, { paths, confirmed: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    const { out: left } = await peek();
    for (const p of paths) assert.ok(!left[p], `${p} deleted`);
});

test('group loose stems: one song.json recording per stem becomes a Stems folder with stems.json; the lead\'s mapping, a syncFrom and the pick follow the group; a second run changes nothing', async () => {
    const sync = JSON.stringify({ version: 1, recording: 's-gtr', anchorType: 'bar', points: [{ time: 1, bar: 1 }] });
    const { lib, peek } = await setup({
        files: { [`${T}/guitar.m4a`]: 'g', [`${T}/bass.m4a`]: 'bb', [`${T}/drums.m4a`]: 'ddd', [`${T}/sync/s-gtr.main.json`]: sync },
        doc: {
            recordings: [
                { id: 's-gtr', role: 'stem', label: 'Guitar', sources: [{ type: 'file', path: 'guitar.m4a', size: 1, sha256: await sha256(u8('g')) }], stem: { instrument: 'guitar' } },
                { id: 's-bass', role: 'stem', label: 'Bass', sources: [{ type: 'file', path: 'bass.m4a', size: 2, sha256: await sha256(u8('bb')) }], stem: { instrument: 'bass' }, syncFrom: 's-gtr' },
                { id: 's-drums', role: 'stem', label: 'Drums', sources: [{ type: 'file', path: 'drums.m4a', size: 3, sha256: await sha256(u8('ddd')) }], stem: { instrument: 'drums' }, syncFrom: 's-gtr' },
                { id: 'mix', role: 'backing', sources: [{ type: 'file', path: 'Tune.flac' }], syncFrom: 's-gtr' },
            ],
            sync: [{ recording: 's-gtr', score: await sha256(u8('score')), file: 'sync/s-gtr.main.json' }],
        },
    });
    assert.equal((await lib.housekeep('groupStems', T, {})).reason, 'not-confirmed');
    const out = await lib.housekeep('groupStems', T, { confirmed: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.recordingId, 'sg-Stems');
    const { t, out: files } = await peek();
    for (const f of ['guitar.m4a', 'bass.m4a', 'drums.m4a']) { assert.ok(!files[`${T}/${f}`], `${f} moved out`); assert.ok(files[`${T}/Stems/${f}`], `${f} moved in`); }
    const doc = (await readSongJson(t, T)).doc;
    assert.deepEqual(doc.recordings.map((r) => [r.id, r.syncFrom]), [['mix', 'sg-Stems']]);
    assert.deepEqual(doc.sync.map((e) => e.recording), ['sg-Stems']);
    assert.deepEqual(doc.selected, { original: 'sg-Stems' });
    assert.equal(JSON.parse(new TextDecoder().decode(await t.read(`${T}/sync/s-gtr.main.json`))).recording, 'sg-Stems');
    const stems = JSON.parse(new TextDecoder().decode(await t.read(`${T}/Stems/stems.json`)));
    assert.deepEqual(stems.stems.map((x) => [x.file, x.name, x.instrument]), [['guitar.m4a', 'Guitar', 'guitar'], ['bass.m4a', 'Bass', 'bass'], ['drums.m4a', 'Drums', 'drums']]);
    t.close();
    const view = lib.snapshot().views.get(T);
    const group = view.recordings.find((r) => r.id === 'sg-Stems');
    assert.equal(group.syncs.length, 1, 'the group keeps the mapping');
    assert.equal(view.recordings.filter((r) => r.role === 'stem').length, 1);
    assert.deepEqual(view.orphaned.sync, []);
    assert.deepEqual(view.problems, []);
    assert.equal((await lib.housekeep('groupStems', T, { confirmed: true })).reason, 'needs-two-stems');
});

test('removePacks: lists pack in Manage files, refuses without confirmation or unknown rel, and deletes confirmed pack', async () => {
    const { lib, peek } = await setup({ files: { [`${T}/Song.mpak`]: 'mpak-bytes' } });
    const sec = (await import('../src/pathFilesModel.js')).songSections(lib.manage(T), []).find((s) => s.key === 'packs');
    assert.ok(sec && sec.rows.length === 1);
    assert.equal(sec.rows[0].name, 'Song.mpak');
    assert.equal(sec.rows[0].acts[0].act, 'remove-pack');
    assert.equal((await lib.housekeep('removePacks', T, { rels: ['Song.mpak'] })).reason, 'not-confirmed');
    assert.equal((await lib.housekeep('removePacks', T, { rels: ['Other.mpak'], confirmed: true })).reason, 'unknown-pack');
    const out = await lib.housekeep('removePacks', T, { rels: ['Song.mpak'], confirmed: true });
    assert.equal(out.ok, true);
    assert.deepEqual(out.deleted, [`${T}/Song.mpak`]);
    const { t, out: files } = await peek();
    assert.ok(!files[`${T}/Song.mpak`], 'pack file was deleted');
    t.close();
});
