// Stem groups: a folder inside a song folder with stems.json is one stem recording (reconcile finds it, the merge lists it), song.json holds only the pick.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { reconcile } from '../src/storage/songFolderReconcile.js';
import { loadSongView } from '../src/storage/songFolderMerge.js';
import { scanUpkeep } from '../src/storage/upkeepScan.js';
import { classifyUnmapped } from '../src/storage/unmappedFiles.js';
import { newSongJson, saveSongJson } from '../src/storage/songJson.js';
import { sha256 } from '../src/mpak/core/index.js';

const enc = new TextEncoder();
const u8 = (s) => (typeof s === 'string' ? enc.encode(s) : s);
const open = async (files = {}) => { const s = createMemoryStore(); await s.open({ create: true }); for (const [p, c] of Object.entries(files)) await s.write(p, u8(c)); return s; };
const hashFile = (store) => async (path) => sha256(await store.read(path));
const F = 'Band/Album/Tune';
const stemsText = (stems, extra = {}) => JSON.stringify({ format: 'majestictab_stems', version: 1, stems, ...extra });

async function load(store, path = F) {
    const r = await reconcile(store, { hashFile: hashFile(store) });
    const root = r.roots.find((x) => x.path === path);
    const { view } = await loadSongView(store, root, { hashes: r.state.hashes });
    return { r, root, view };
}

test('a folder with stems.json is a stem group: its audio and stems.json are not stray, the recording lists its files', async () => {
    const gh = await sha256(u8('gtr')), bh = await sha256(u8('bass'));
    const s = await open({
        [`${F}/Tune.gp5`]: 'score', [`${F}/Full band/Guitar.flac`]: 'gtr', [`${F}/Full band/Bass.flac`]: 'bass',
        [`${F}/Full band/stems.json`]: stemsText([{ file: 'Guitar.flac', name: 'Guitar', instrument: 'guitar', sha256: gh, size: 3 }, { file: 'Bass.flac', name: 'Bass', instrument: 'bass', sha256: bh, size: 4 }], { mix: 'orig' }),
    });
    const { root, view } = await load(s);
    assert.deepEqual(root.parts.stemGroups, [{ dir: 'Full band', stemsJson: 'Full band/stems.json', audio: ['Full band/Bass.flac', 'Full band/Guitar.flac'] }]);
    assert.deepEqual(root.flags, []);
    assert.deepEqual(root.parts.other, []);
    assert.deepEqual(root.parts.tabFolders, []);
    const rec = view.recordings.find((r) => r.role === 'stem');
    assert.ok(rec);
    assert.match(rec.id, /^sg-Full-band-[0-9a-f]{8}$/);
    assert.deepEqual(rec.sources.map((x) => x.path), ['Full band/Guitar.flac', 'Full band/Bass.flac']);
    assert.deepEqual(rec.sources.map((x) => x.sha256), [gh, bh]);
    assert.deepEqual(rec.stems.map((x) => [x.label, x.stem.instrument]), [['Guitar', 'guitar'], ['Bass', 'bass']]);
    assert.equal(rec.stemGroup.mix, 'orig');
    assert.deepEqual(rec.origins, [{ kind: 'stems-folder', dir: 'Full band', file: 'Full band/stems.json' }]);
    assert.deepEqual(view.unmapped, { audio: [], other: [] });
    assert.deepEqual(view.missing, []);
    assert.deepEqual(view.problems.filter((p) => p.code !== 'stems-mix-unknown'), []);
    assert.equal(view.problems.find((p) => p.code === 'stems-mix-unknown').mix, 'orig');
    const up = scanUpkeep({ roots: [root], unfiled: [], issues: [], state: { table: {} } }, { views: { [F]: view } });
    assert.deepEqual(up.rows.filter((r) => r.rel?.startsWith('Full band')), []);
});

test('the pick is the only thing song.json holds: selected names the stem recording and raises no problem', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/Stems/a.flac`]: 'a', [`${F}/Stems/stems.json`]: stemsText([{ file: 'a.flac', size: 1 }]) });
    let { view } = await load(s);
    const id = view.recordings.find((r) => r.role === 'stem').id;
    assert.equal(id, 'sg-Stems');
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), selected: { original: id } } });
    ({ view } = await load(s));
    assert.equal(view.selected.original, id);
    assert.deepEqual(view.problems, []);
});

test('a listed file that is gone is missing, an unlisted audio file is unmapped, an unreadable stems.json gives no recording and no stray files', async () => {
    const s = await open({
        [`${F}/Tune.gp5`]: 'score', [`${F}/G/a.flac`]: 'a', [`${F}/G/extra.flac`]: 'x', [`${F}/G/cover.jpg`]: 'n',
        [`${F}/G/stems.json`]: stemsText([{ file: 'a.flac', size: 1 }, { file: 'gone.flac', size: 9, sha256: 'c'.repeat(64) }]),
        [`${F}/Broken/b.flac`]: 'b', [`${F}/Broken/stems.json`]: 'not json',
    });
    const { view, root } = await load(s);
    assert.equal(view.recordings.filter((r) => r.role === 'stem').length, 1);
    assert.deepEqual(view.missing, [{ recording: 'sg-G', path: 'G/gone.flac', stemGroup: 'G' }]);
    assert.deepEqual(view.unmapped.audio, ['G/extra.flac']);
    assert.deepEqual(view.unmapped.other, ['G/cover.jpg']);
    assert.ok(view.problems.some((p) => p.code === 'stems-json-unreadable' && p.dir === 'Broken'));
    const c = classifyUnmapped({ root, view });
    assert.equal(c.missing[0].size, 9);
    assert.equal(c.missing[0].sha256, 'c'.repeat(64));
});

test('a folder with both a score and stems.json is flagged and not guessed: no tab folder, no stem group', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/Mixed/other.gp5`]: 'score2', [`${F}/Mixed/a.flac`]: 'a', [`${F}/Mixed/stems.json`]: stemsText([{ file: 'a.flac' }]) });
    const { root, view } = await load(s);
    assert.ok(root.flags.some((f) => f.code === 'stem-group-and-score' && f.dir === 'Mixed'));
    assert.deepEqual(root.parts.stemGroups, []);
    assert.deepEqual(root.parts.tabFolders, []);
    assert.equal(view.recordings.filter((r) => r.role === 'stem').length, 0);
    const up = scanUpkeep({ roots: [root], unfiled: [], issues: [], state: { table: {} } }, { views: { [F]: view } });
    assert.deepEqual(up.rows.filter((r) => r.kind === 'stem-group-and-score').map((r) => [r.path, r.actions]), [[`${F}/Mixed`, []]]);
});

test('a folder without stems.json keeps the old behaviour: a one-score subfolder is still a tab folder', async () => {
    const s = await open({ [`${F}/song.json`]: JSON.stringify(newSongJson()), [`${F}/Lead/lead.gp5`]: 'lead', [`${F}/Lead/take.flac`]: 'x' });
    const { root } = await load(s);
    assert.equal(root.parts.tabFolders.length, 1);
    assert.deepEqual(root.parts.stemGroups, []);
});

test('a stem group keeps its mappings: a song-level sync file named in song.json under the group id is the group\'s; one for no recording is orphaned', async () => {
    const { writeMappingFile } = await import('../src/folderLibraryWrite.js');
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/Stems/a.flac`]: 'a', [`${F}/Stems/b.flac`]: 'b', [`${F}/Stems/stems.json`]: stemsText([{ file: 'a.flac', size: 1 }, { file: 'b.flac', size: 1 }]) });
    let { view } = await load(s);
    const score = view.scores[0].sha256;
    const points = [{ bar: 0, ms: 0 }, { bar: 4, ms: 8000 }];
    const out = await writeMappingFile(s, view, { scoreSha: score, recordingId: 'sg-Stems', anchorType: 'bar', points });
    assert.equal(out.ok, true);
    ({ view } = await load(s));
    const rec = view.recordings.find((r) => r.id === 'sg-Stems');
    assert.equal(rec.syncs.length, 1);
    assert.equal(rec.syncs[0].score, score);
    assert.deepEqual(rec.syncs[0].data.points, points);
    assert.deepEqual(view.orphaned.sync, []);
    // a second write of the same mapping file updates it in place
    const out2 = await writeMappingFile(s, view, { scoreSha: score, recordingId: 'sg-Stems', anchorType: 'bar', points: [{ bar: 0, ms: 100 }] });
    assert.equal(out2.ok, true);
    ({ view } = await load(s));
    assert.deepEqual(view.recordings.find((r) => r.id === 'sg-Stems').syncs[0].data.points, [{ bar: 0, ms: 100 }]);
    // a sync entry for an id nothing has stays orphaned
    await s.write(`${F}/sync/ghost.json`, u8(JSON.stringify({ version: 1, recording: 'ghost', anchorType: 'bar', points: [] })));
    const doc = JSON.parse(new TextDecoder().decode(await s.read(`${F}/song.json`)));
    doc.sync.push({ recording: 'ghost', score, file: 'sync/ghost.json' });
    await s.write(`${F}/song.json`, u8(JSON.stringify(doc)));
    ({ view } = await load(s));
    assert.deepEqual(view.orphaned.sync.map((o) => [o.recording, o.reason]), [['ghost', 'unknown-recording']]);
});
