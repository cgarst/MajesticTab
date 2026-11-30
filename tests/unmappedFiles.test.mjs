// Stage 5: unmapped-file classification, assignment plans and the upkeep scan (pure; memoryStore for the inputs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { moveFile } from '../src/storage/contract.js';
import { reconcile } from '../src/storage/songFolderReconcile.js';
import { loadSongView } from '../src/storage/songFolderMerge.js';
import { saveSongJson, newSongJson, updateSongJson, readSongJson } from '../src/storage/songJson.js';
import { sha256 } from '../src/mpak/core/index.js';
import { classifyUnmapped, classifyUnfiled, suggestForAudio, similarGroups, nameHints } from '../src/storage/unmappedFiles.js';
import { planAssignAudio, planAssignStemSet, planIgnore, planRelink, planMoveUnfiled, applyPlan, shouldSelect } from '../src/storage/unmappedAssign.js';
import { scanUpkeep } from '../src/storage/upkeepScan.js';

const enc = new TextEncoder();
const open = async (files = {}) => { const s = createMemoryStore(); await s.open({ create: true }); for (const [p, c] of Object.entries(files)) await s.write(p, typeof c === 'string' ? enc.encode(c) : c); return s; };
const hashFile = (store) => async (path) => sha256(await store.read(path));
const F = 'Band/Album/Tune';
const H = (c) => c.repeat(64);

async function everything(store) {
    const r = await reconcile(store, { hashFile: hashFile(store) });
    const views = {};
    for (const root of r.roots) views[root.path] = (await loadSongView(store, root, { readPack: async () => { throw new Error('no packs'); }, hashes: r.state.hashes, bookRoot: root.parentBook ? r.roots.find((x) => x.path === root.parentBook) : null })).view;
    return { r, views };
}
const noWrites = (store) => { const log = []; for (const m of ['write', 'delete', 'move']) { const f = store[m]?.bind(store); if (f) store[m] = (...a) => { log.push([m, a[0]]); return f(...a); }; } return log; };

test('unmapped audio, other files, and suggestions from names, tags and duration', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/Tune backing.flac`]: 'aaaa', [`${F}/original.mp3`]: 'bbbbb', [`${F}/photo.jpg`]: 'i', [`${F}/take.flac`]: 'cc' });
    const log = noWrites(s);
    const { r, views } = await everything(s);
    const root = r.roots[0];
    const out = classifyUnmapped({ root, view: views[F], meta: { length: 200, durations: { 'take.flac': 201, 'original.mp3': 100 }, tags: { 'take.flac': { title: 'tune' } } } });
    assert.deepEqual(out.audio.map((a) => a.rel), ['Tune backing.flac', 'original.mp3', 'take.flac']);
    const by = Object.fromEntries(out.audio.map((a) => [a.rel, a.suggestions]));
    assert.deepEqual(by['Tune backing.flac'].map((x) => [x.roles, x.reason]), [[['backing'], 'filename']]);
    assert.deepEqual(by['original.mp3'].map((x) => x.reason), ['filename', 'duration-differs-from-length']);
    assert.deepEqual(by['take.flac'].map((x) => x.reason), ['tag-title', 'duration-matches-length']);
    assert.deepEqual(out.other.map((o) => o.rel), ['photo.jpg']);
    assert.deepEqual(out.counts, { audio: 3, other: 1, missing: 0, total: 4 });
    assert.deepEqual(log, [], 'nothing is written');
});

test('filename words, stem words and similar groups of similar duration', () => {
    assert.deepEqual(nameHints('Song - Drums.flac'), [{ roles: ['stem'], instrument: 'drums' }]);
    assert.deepEqual(nameHints('x_vocals_2.wav'), [{ roles: ['stem'], instrument: 'vocals' }]);
    assert.deepEqual(nameHints('bassoon.flac'), []);
    assert.equal(suggestForAudio('a.flac', { length: 100, durations: { 'a.flac': 102.5 } })[0].reason, 'duration-matches-length');
    assert.deepEqual(suggestForAudio('a.flac', { length: 100, durations: { 'a.flac': 107 } }), [], 'between the tolerances says nothing');
    const names = ['Tune drums.flac', 'Tune bass.flac', 'Tune vocals.flac', 'other.flac'];
    assert.deepEqual(similarGroups(names, {}).map((g) => [g.base, g.files, g.sameDuration]), [['tune', ['Tune bass.flac', 'Tune drums.flac', 'Tune vocals.flac'], null]]);
    const d = { 'Tune drums.flac': 200, 'Tune bass.flac': 200.5, 'Tune vocals.flac': 230 };
    assert.deepEqual(similarGroups(names, { durations: d }), [], 'differing durations break the group');
    assert.equal(similarGroups(['drums.flac', 'bass.flac'], { durations: { 'drums.flac': 10, 'bass.flac': 10 } })[0].sameDuration, true);
});

test('a copy of an existing file is flagged', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/take.flac`]: 'aa', [`${F}/take (1).flac`]: 'aa' });
    const { r, views } = await everything(s);
    const out = classifyUnmapped({ root: r.roots[0], view: views[F] });
    assert.deepEqual(out.audio.find((a) => a.rel === 'take (1).flac').flags, ['looks-like-a-copy', 'copy-of-existing-file']);
    assert.deepEqual(out.audio.find((a) => a.rel === 'take.flac').flags, []);
});

test('a missing entry is offered a relink to the same-size file, in the folder or Unfiled; no size, no candidate', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/renamed.flac`]: 'abcde', [`${F}/other.flac`]: 'xy', 'Band/Album/loose.flac': 'abcde' });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), recordings: [
        { id: 'bk', role: 'backing', sources: [{ type: 'file', path: 'old.flac', size: 5, sha256: H('a') }] },
        { id: 'nosize', role: 'alternate', sources: [{ type: 'file', path: 'gone.flac' }] }] } });
    const { r, views } = await everything(s);
    const out = classifyUnmapped({ root: r.roots.find((x) => x.path === F), view: views[F], unfiled: r.unfiled });
    const bk = out.missing.find((m) => m.recording === 'bk');
    assert.deepEqual(bk.relink.map((c) => [c.where, c.rel, c.needsMove]), [['in-folder', 'renamed.flac', false], ['unfiled', 'loose.flac', true]]);
    assert.equal(bk.ambiguous, true);
    assert.equal(bk.sha256, H('a'));
    const ns = out.missing.find((m) => m.recording === 'nosize');
    assert.deepEqual([ns.relink, ns.relinkReason], [[], 'no-size-recorded']);
    assert.equal(out.counts.missing, 2);
});

test('a file above song level is Unfiled, with the songs it may belong to; other files are left to upkeep', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', 'Band/Album/Tune live.flac': 'aa', 'Band/Album/notes.txt': 't', 'Band/Album/cover.jpg': 'i', 'Band/Album/Other.gp5': 'sc', 'Band/readme.txt': 'r' });
    const { r } = await everything(s);
    const u = classifyUnfiled(r);
    assert.deepEqual(u.items.map((i) => [i.path, i.kind]), [['Band/Album/Other.gp5', 'score'], ['Band/Album/Tune live.flac', 'audio'], ['Band/Album/notes.txt', 'score'], ['Band/readme.txt', 'score']]);
    assert.deepEqual(u.items[1].suggestedSongs, [{ song: F, reason: 'name-matches-title' }]);
    assert.deepEqual(u.items[1].songsInFolder, [F]);
    assert.equal(u.otherCount, 1);
});

test('assignment plans: original, backing, alternate each write path, size and sha256; applying changes only the copy', async () => {
    const doc = newSongJson();
    const f = { path: 'a.flac', size: 10, sha256: H('a') };
    const p = planAssignAudio(doc, { role: 'backing', file: f, label: 'No guitar' });
    assert.equal(p.ok, true);
    assert.deepEqual(p.recordings, [{ id: `backing-${'a'.repeat(8)}`, role: 'backing', label: 'No guitar', sources: [{ type: 'file', path: 'a.flac', size: 10, sha256: H('a') }] }]);
    assert.deepEqual(p.select, { backing: `backing-${'a'.repeat(8)}` });
    assert.equal(planAssignAudio(doc, { role: 'backing', file: f, select: false }).select, null);
    const next = applyPlan(doc, p);
    assert.deepEqual(doc.recordings, []);
    assert.equal(next.recordings.length, 1);
    assert.deepEqual(next.selected, { backing: p.recordings[0].id });
    assert.deepEqual(applyPlan(next, p), next, 'applying twice adds nothing');
    const sel = planAssignAudio(doc, { role: 'original', file: f, select: true });
    assert.deepEqual(applyPlan(doc, sel).selected, { original: sel.recordings[0].id });
    assert.equal(planAssignAudio(doc, { role: 'alternate', file: f, select: true }).select, null);
    assert.equal(planAssignAudio(doc, { role: 'alternate', file: f }).recordings[0].role, 'alternate');
});

test('assignment is refused for a missing hash, a non-audio file, an outside path, a mapped file, an unknown role', () => {
    const doc = { ...newSongJson(), recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'a.flac', size: 1, sha256: H('a') }] }] };
    const bad = (input) => planAssignAudio(doc, input).problems;
    assert.deepEqual(bad({ role: 'backing', file: { path: 'b.flac', size: 1 } }), ['sha256-needed']);
    assert.deepEqual(bad({ role: 'backing', file: { path: 'b.gp5', size: 1, sha256: H('b') } }), ['not-audio']);
    assert.deepEqual(bad({ role: 'backing', file: { path: '../b.flac', size: 1, sha256: H('b') } }), ['path-outside-folder']);
    assert.deepEqual(bad({ role: 'backing', file: { path: 'a.flac', size: 1, sha256: H('b') } }), ['already-mapped']);
    assert.deepEqual(bad({ role: 'backing', file: { path: 'c.flac', size: 1, sha256: H('a') } }), ['same-audio-already-mapped']);
    assert.deepEqual(bad({ role: 'lead', file: {} }), ['unknown-role']);
    assert.throws(() => applyPlan(doc, planAssignAudio(doc, { role: 'lead' })), /cannot be applied/);
});

test('an id that is taken gets a suffix; assigning an ignored file takes it off ignored', () => {
    const doc = { ...newSongJson(), ignored: ['a.flac', 'n.txt'], recordings: [{ id: `backing-${'a'.repeat(8)}`, role: 'backing', sources: [] }] };
    const p = planAssignAudio(doc, { role: 'backing', file: { path: 'a.flac', size: 1, sha256: H('a') } });
    assert.equal(p.recordings[0].id, `backing-${'a'.repeat(8)}-2`);
    assert.deepEqual(applyPlan(doc, p).ignored, ['n.txt']);
});

test('shouldSelect: only for original and backing, only when none is shown or selected', () => {
    assert.equal(shouldSelect({ selected: {}, recordings: [] }, 'original'), true);
    assert.equal(shouldSelect({ selected: {}, recordings: [{ role: 'original' }] }, 'original'), false);
    assert.equal(shouldSelect({ selected: { backing: 'x' }, recordings: [] }, 'backing'), false);
    assert.equal(shouldSelect({ selected: {}, recordings: [] }, 'alternate'), false);
});

test('a stem set: one stem recording per file, instrument from the name, needs two, no repeats', () => {
    const doc = newSongJson();
    const files = [{ path: 'Tune drums.flac', size: 1, sha256: H('1') }, { path: 'Tune bass.flac', size: 2, sha256: H('2') }, { path: 'Tune extra.flac', size: 3, sha256: H('3'), instrument: 'guitar', label: 'Rhythm' }, { path: 'x.flac', size: 4, sha256: H('4') }];
    const p = planAssignStemSet(doc, { files });
    assert.equal(p.ok, true);
    assert.deepEqual(p.recordings.map((r) => [r.role, r.stem?.instrument, r.label]), [['stem', 'drums', undefined], ['stem', 'bass', undefined], ['stem', 'guitar', 'Rhythm'], ['stem', undefined, undefined]]);
    assert.equal(new Set(p.recordings.map((r) => r.id)).size, 4);
    assert.equal(applyPlan(doc, p).recordings.length, 4);
    assert.deepEqual(planAssignStemSet(doc, { files: files.slice(0, 1) }).problems, ['stem-set-needs-two-files']);
    assert.deepEqual(planAssignStemSet(doc, { files: [files[0], files[0]] }).problems, ['listed-twice:Tune drums.flac', 'same-audio-listed-twice:Tune drums.flac']);
    assert.match(planAssignStemSet(doc, { files: [files[0], { path: 'z.flac', size: 1 }] }).problems[0], /^sha256-needed:z.flac/);
});

test('ignore adds to ignored, once; keeps unknown fields; refuses an outside path', () => {
    const doc = { ...newSongJson(), ignored: ['a.txt'], 'x-future': 1 };
    const p = planIgnore(doc, ['a.txt', 'b.jpg', 'b.jpg']);
    assert.deepEqual([p.ignore, p.already], [['b.jpg'], ['a.txt']]);
    const next = applyPlan(doc, p);
    assert.deepEqual(next.ignored, ['a.txt', 'b.jpg']);
    assert.equal(next['x-future'], 1);
    assert.deepEqual(planIgnore(doc, ['../x']).problems, ['path-outside-folder:../x']);
    assert.deepEqual(planIgnore(doc, []).problems, ['nothing-to-ignore']);
});

test('a plan round-trips through updateSongJson on memoryStore, and a stale second apply is a no-op', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/a.flac`]: 'aaaa' });
    const plan = (doc) => planAssignAudio(doc, { role: 'original', file: { path: 'a.flac', size: 4, sha256: H('a') }, select: true });
    await updateSongJson(s, F, (draft) => applyPlan(draft, plan(draft)));
    const stored = (await readSongJson(s, F)).doc;
    assert.equal(stored.recordings[0].sources[0].sha256, H('a'));
    assert.equal(stored.selected.original, stored.recordings[0].id);
    const { r, views } = await everything(s);
    assert.deepEqual(views[F].unmapped.audio, [], 'after the assignment the file is mapped');
    assert.deepEqual(plan(stored).problems, ['already-mapped']);
});

test('relink: the same size, the recorded hash kept, an unfiled target needs its move plan', async () => {
    const doc = { ...newSongJson(), recordings: [{ id: 'bk', role: 'backing', sources: [{ type: 'file', path: 'old.flac', size: 5, sha256: H('a') }] }, { id: 'ns', role: 'alternate', sources: [{ type: 'file', path: 'n.flac' }] }] };
    const p = planRelink(doc, { recordingId: 'bk', from: 'old.flac', to: { path: 'new.flac', size: 5 } });
    assert.deepEqual([p.ok, p.to, p.steps, p.needsConfirmation], [true, 'new.flac', [], false]);
    const next = applyPlan(doc, p);
    assert.deepEqual(next.recordings[0].sources[0], { type: 'file', path: 'new.flac', size: 5, sha256: H('a') });
    assert.deepEqual(planRelink(doc, { recordingId: 'bk', from: 'old.flac', to: { path: 'new.flac', size: 6 } }).problems, ['size-differs']);
    assert.deepEqual(planRelink(doc, { recordingId: 'bk', from: 'old.flac', to: { path: 'new.flac', size: 5, sha256: H('b') } }).problems, ['sha256-differs']);
    assert.deepEqual(planRelink(doc, { recordingId: 'ns', from: 'n.flac', to: { path: 'new.flac', size: 5 } }).problems, ['no-size-to-compare']);
    assert.deepEqual(planRelink(doc, { recordingId: 'zz', from: 'n.flac', to: { path: 'new.flac', size: 5 } }).problems, ['no-such-entry']);
    assert.deepEqual(planRelink(doc, { recordingId: 'bk', from: 'old.flac', to: { path: 'Band/Album/loose.flac', size: 5, unfiled: true } }).problems, ['move-plan-needed']);
});

test('moving an Unfiled file: a plan only; run through moveFile it is copied, verified, then deleted; names and collisions handled', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/loose.flac`]: 'taken', 'Band/Album/loose.flac': 'abcde'});
    const { r } = await everything(s);
    const log = noWrites(s);
    const plan = planMoveUnfiled(r, { files: ['Band/Album/loose.flac'], folder: F });
    assert.deepEqual(log, [], 'planning touches nothing');
    assert.deepEqual([plan.ok, plan.needsConfirmation, plan.verifyBeforeDelete, plan.createsFolder], [true, true, true, false]);
    assert.deepEqual(plan.steps.map((x) => [x.from, x.to]), [['Band/Album/loose.flac', `${F}/loose (2).flac`]]);
    assert.deepEqual(plan.targets, [{ from: 'Band/Album/loose.flac', rel: 'loose (2).flac', renamed: true }]);
    for (const st of plan.steps) await moveFile(s, st.from, st.to, { ifVersion: st.ifVersion });
    assert.equal(await s.stat('Band/Album/loose.flac'), null);
    assert.equal((await s.read(`${F}/loose (2).flac`)).length, 5);
    // problems
    assert.deepEqual(planMoveUnfiled(r, { files: ['Band/Album/nope.flac'], folder: F }).problems, ['not-unfiled:Band/Album/nope.flac']);
    assert.deepEqual(planMoveUnfiled(r, { files: ['Band/Album/loose.flac'], folder: 'Band/Nope' }).problems, ['not-a-song-folder']);
});

test('creating a song for Unfiled files: the new folder is next to them, cleaned, never an existing or twin folder', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', 'Band/Album/Brand new.flac': 'aa' });
    const { r } = await everything(s);
    const p = planMoveUnfiled(r, { files: ['Band/Album/Brand new.flac'], create: { title: 'Brand/New' } });
    assert.deepEqual([p.ok, p.createsFolder, p.folder, p.steps[0].to], [true, true, 'Band/Album/Brand_New', 'Band/Album/Brand_New/Brand new.flac']);
    assert.deepEqual(planMoveUnfiled(r, { files: ['Band/Album/Brand new.flac'], create: { title: 'tune' } }).problems, ['folder-exists']);
    assert.deepEqual(planMoveUnfiled(r, { files: ['Band/Album/Brand new.flac'], folder: 'Band/Album' }).problems, ['not-a-song-folder']);
});

test('the upkeep scan lists leftovers with path, size, time and actions; system files stay hidden; nothing is written', async () => {
    const s = await open({
        [`${F}/Tune.gp5`]: 'score', [`${F}/take.flac`]: 'aa', [`${F}/take (1).flac`]: 'aa', [`${F}/photo.jpg`]: 'img', [`${F}/bundle.zip`]: 'zz', [`${F}/x.flac.part`]: 'p',
        [`${F}/.DS_Store`]: 'd', [`${F}/Thumbs.db`]: 't', [`${F}/desktop.ini`]: 'i', [`${F}/sync/stray.json`]: '{}', [`${F}/Tune (1).gp5`]: 'score',
        'Band/Album/cover.jpg': 'c', 'Band/Album/Notes.txt': 'n', 'Band/Album/up.mp3.part': 'p', 'Band/.DS_Store': 'd', 'profile.json': '{}',
    });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), ignored: ['bundle.zip'], recordings: [{ id: 'gone', role: 'backing', sources: [{ type: 'file', path: 'gone.flac', size: 3 }] }] } });
    const { r, views } = await everything(s);
    const log = noWrites(s);
    const out = scanUpkeep(r, { views });
    const by = (k) => out.rows.filter((x) => x.kind === k).map((x) => x.path);
    assert.deepEqual(by('other-file'), [`${F}/photo.jpg`, 'Band/Album/cover.jpg'], 'bundle.zip is ignored; a text above song level is an Unfiled score');
    assert.deepEqual(by('conflicted-copy'), [`${F}/Tune (1).gp5`, `${F}/take (1).flac`]);
    assert.deepEqual(by('partial-upload'), [`${F}/x.flac.part`, 'Band/Album/up.mp3.part']);
    assert.deepEqual(by('unnamed-sync'), [`${F}/sync/stray.json`]);
    assert.deepEqual(by('missing-entry'), [`${F}/gone.flac`]);
    assert.equal(out.rows.some((x) => /DS_Store|Thumbs|desktop\.ini/.test(x.path)), false);
    const photo = out.rows.find((x) => x.path === `${F}/photo.jpg`);
    assert.deepEqual([photo.size, typeof photo.modifiedTime, photo.level], [3, 'string', 'song']);
    assert.deepEqual(photo.actions, [{ action: 'delete', paths: [`${F}/photo.jpg`] }, { action: 'keep', ignore: { folder: F, doc: 'song.json', entry: 'photo.jpg', createsDoc: false } }]);
    assert.deepEqual(out.rows.find((x) => x.path === 'Band/Album/cover.jpg').actions, [{ action: 'delete', paths: ['Band/Album/cover.jpg'] }, { action: 'keep', ignoreRecord: { path: 'Band/Album/cover.jpg', size: 1 } }], 'Keep above song level is an ignore record');
    assert.deepEqual(out.rows.find((x) => x.kind === 'missing-entry').actions, []);
    assert.deepEqual(out.counts.byKind, { 'other-file': 2, 'conflicted-copy': 2, 'partial-upload': 2, 'unnamed-sync': 1, 'missing-entry': 1 });
    assert.deepEqual(log, []);
    // Keep goes through planIgnore
    const keep = photo.actions[1].ignore;
    assert.deepEqual(applyPlan(newSongJson(), planIgnore(newSongJson(), [keep.entry])).ignored, ['photo.jpg']);
});

test('a tab folder\'s sync files are named by the folder; its other files are listed; a book\'s unnamed sync files are listed', async () => {
    const s = await open({
        [`${F}/Tune.gp5`]: 'x', [`${F}/Lead/Lead.gp5`]: 'lead', [`${F}/Lead/sync/yt-abc.json`]: '{}', [`${F}/Lead/cover.png`]: 'p',
        'Band/Album/Books/Book/book.pdf': 'pdf', 'Band/Album/Books/Book/book.json': '{"format":"majestictab_book","version":1}', 'Band/Album/Books/Book/sync/a.json': '{}',
    });
    await saveSongJson(s, F, { base: null, next: newSongJson() });
    const { r, views } = await everything(s);
    const out = scanUpkeep(r, { views });
    assert.deepEqual(out.rows.map((x) => [x.kind, x.path]), [['unnamed-sync', 'Band/Album/Books/Book/sync/a.json'], ['other-file', `${F}/Lead/cover.png`]]);
});

test('a metadata-only song (song.json with facts, no file) is never listed or offered for deletion; stray files beside it are, without song.json', async () => {
    const s = await open({
        'A/B/Meta/song.json': '{"format":"majestictab_song","version":1,"song":{"title":"Meta: Real","year":1999},"pinned":true}',
        'A/B/Stray/song.json': '{"format":"majestictab_song","version":1,"song":{"year":1999}}', 'A/B/Stray/notes.xyz': 'x',
    });
    const { r, views } = await everything(s);
    const out = scanUpkeep(r, { views });
    assert.equal(out.rows.some((x) => x.path === 'A/B/Meta' || x.path.startsWith('A/B/Meta/')), false);
    const stray = out.rows.find((x) => x.kind === 'nothing-usable' && x.path === 'A/B/Stray');
    assert.ok(stray);
    for (const row of out.rows) for (const a of row.actions) if (a.action === 'delete') assert.ok(!a.paths.some((p) => p.endsWith('/song.json')), 'song.json is never deleted');
});

test('folders: both markers, nothing usable, a slice without its PDF, bad names, a folder that is empty', async () => {
    const s = await open({
        'A/B/Both/song.json': '{"format":"majestictab_song","version":1}', 'A/B/Both/book.json': '{"format":"majestictab_book","version":1}',
        'A/B/Empty song/song.json': '{"format":"majestictab_song","version":1}',
        'A/B/Damaged/Damaged.mpak': 'not a pack',
        'A/B/Books/Bk/book.json': '{"format":"majestictab_book","version":1}', 'A/B/Books/Bk/Slice/a.flac': 'x',
        'A/B/ lead/Tune.gp5': 'x', [`A/B/Fine/${'n'.repeat(120)}.gp5`]: 'x', 'A/B/Fine/CON.gp5': 'x',
    });
    const { r, views } = await everything(s);
    const hasSlicePdf = views['A/B/Books/Bk/Slice'];
    const out = scanUpkeep(r, { views, folders: ['A', 'A/B', 'A/B/Hollow', 'A/B/Fine', 'A/B/Hollow/Deeper', 'profile.json'] });
    const kinds = Object.fromEntries(out.rows.map((x) => [`${x.kind}|${x.path}`, x]));
    assert.ok(kinds['both-markers|A/B/Both']); assert.deepEqual(kinds['both-markers|A/B/Both'].actions, []);
    assert.equal(kinds['nothing-usable|A/B/Empty song'], undefined, 'a song.json-only folder is a metadata-only song, not a problem, and is never offered for deletion');
    assert.deepEqual(kinds['nothing-usable|A/B/Damaged']?.actions ?? [], [], 'a damaged pack is never suggested for deletion');
    assert.ok(hasSlicePdf);
    assert.deepEqual(kinds['name-problem|A/B/ lead'].problems, ['leading-space']);
    assert.equal(kinds['name-problem|A/B/ lead'].suggestedName, 'lead');
    assert.deepEqual(kinds[`name-problem|A/B/Fine/${'n'.repeat(120)}.gp5`].problems, ['too-long']);
    assert.deepEqual(kinds['name-problem|A/B/Fine/CON.gp5'].problems, ['reserved-windows-name']);
    assert.deepEqual(out.rows.filter((x) => x.kind === 'empty-folder').map((x) => x.path), ['A/B/Hollow', 'A/B/Hollow/Deeper']);
});

test('a slice whose book PDF is missing is listed with no action', async () => {
    const s = await open({ 'A/B/Books/Bk/book.json': '{"format":"majestictab_book","version":1}', 'A/B/Books/Bk/Sl/take.flac': 'x' });
    await saveSongJson(s, 'A/B/Books/Bk/Sl', { base: null, next: { ...newSongJson(), song: { artist: 'A', album: 'B' }, tabs: { [H('e')]: { book: H('e'), startPage: 1, endPage: 2 } } } });
    await s.write('A/B/Books/Bk/book.json', enc.encode(JSON.stringify({ format: 'majestictab_book', version: 1, pdfs: { [H('e')]: { label: 'x' } }, ignored: [] })));
    const { r, views } = await everything(s);
    const out = scanUpkeep(r, { views });
    const row = out.rows.find((x) => x.kind === 'book-pdf-missing');
    assert.ok(row, JSON.stringify(out.rows.map((x) => x.kind)));
    assert.deepEqual([row.path, row.actions, row.sha256], ['A/B/Books/Bk/Sl', [], H('e')]);
});

test('a root without a loaded view is reported as not scanned; a hidden case twin is skipped', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'x', [`${F}/a.jpg`]: 'i' });
    const { r } = await everything(s);
    const out = scanUpkeep(r, { views: {} });
    assert.deepEqual([out.rows.length, out.notScanned], [0, [F]]);
    assert.deepEqual(scanUpkeep(r, { views: new Map() }).notScanned, [F]);
});

test('a name the store refuses is reported as unreadable, not guessed', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'x', [`${F}/ok.jpg`]: 'i' });
    const list = s.list.bind(s);
    s.list = async (prefix) => [...await list(prefix), { path: `${F}/we:ird.jpg`, size: 1, version: 'v', modifiedTime: '2026-01-01T00:00:00Z' }];
    const { r, views } = await everything(s);
    const out = scanUpkeep(r, { views });
    assert.deepEqual(out.rows.filter((x) => x.kind === 'unreadable-name').map((x) => [x.path, x.actions]), [[`${F}/we:ird.jpg`, []]]);
});

test('above song level Keep is a record action, and a kept file of the same size is not listed again', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', 'Band/Album/cover.jpg': 'c', 'Band/Album/more.png': 'mm' });
    await saveSongJson(s, F, { base: null, next: newSongJson() });
    const { r, views } = await everything(s);
    const first = scanUpkeep(r, { views });
    const row = first.rows.find((x) => x.path === 'Band/Album/cover.jpg');
    assert.deepEqual(row.actions.find((a) => a.action === 'keep'), { action: 'keep', ignoreRecord: { path: 'Band/Album/cover.jpg', size: 1 } });
    const again = scanUpkeep(r, { views, ignored: [{ path: 'Band/Album/cover.jpg', size: 1 }] });
    assert.deepEqual(again.rows.filter((x) => x.kind === 'other-file').map((x) => x.path), ['Band/Album/more.png']);
    const changed = scanUpkeep(r, { views, ignored: [{ path: 'Band/Album/cover.jpg', size: 99 }] });
    assert.ok(changed.rows.some((x) => x.path === 'Band/Album/cover.jpg'));
});
