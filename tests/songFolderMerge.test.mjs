// The runtime merge against memoryStore (stage 4): hand-dropped folders, packs read by range, loose files, song.json and sync/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { reconcile } from '../src/storage/songFolderReconcile.js';
import { loadSongView, buildSongView, syncFor } from '../src/storage/songFolderMerge.js';
import { createPackSummaryReader } from '../src/storage/songFolderPackReader.js';
import { saveSongJson, newSongJson, updateSongJson } from '../src/storage/songJson.js';
import { newBookJson, saveBookJson } from '../src/storage/bookJson.js';
import { buildMpak, concatParts, sha256 } from '../src/mpak/core/index.js';

const enc = new TextEncoder();
const u8 = (s) => (typeof s === 'string' ? enc.encode(s) : s);
const open = async (files = {}, opts) => { const s = createMemoryStore(opts); await s.open({ create: true }); for (const [p, c] of Object.entries(files)) await s.write(p, u8(c)); return s; };
const hashFile = (store) => async (path) => sha256(await store.read(path));
const F = 'Band/Album/Tune';
const syncFile = (points, extra = {}) => JSON.stringify({ version: 1, recording: 'x', score: 'y', anchorType: 'bar', points, ...extra });
const P = (...ms) => ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0, source: 'manual' }));
const fakeReader = (packs) => async (_store, { rel }) => { if (!packs[rel]) throw new Error('unreadable pack'); return packs[rel]; };

async function load(store, path = F, deps = {}) {
    const r = await reconcile(store, { hashFile: hashFile(store) });
    const root = r.roots.find((x) => x.path === path);
    return { r, root, ...(await loadSongView(store, root, { hashes: r.state.hashes, ...deps })) };
}

test('a hand-dropped folder with no song.json is a usable song: names from the folders, one score, unmapped audio, nothing written', async () => {
    const s = await open({ [`${F}/Tune.gp5`]: 'score', [`${F}/take.flac`]: 'audio', [`${F}/photo.jpg`]: 'img' });
    const writes = [];
    const w = s.write.bind(s); s.write = (...a) => { writes.push(a[0]); return w(...a); };
    const { view } = await load(s);
    assert.deepEqual([view.artist, view.album, view.title], ['Band', 'Album', 'Tune']);
    assert.equal(view.hasSongJson, false);
    assert.equal(view.scores.length, 1);
    assert.equal(view.scores[0].format, 'gp5');
    assert.equal(view.scores[0].sha256, await sha256(u8('score')));
    assert.equal(view.defaultTab, view.scores[0].sha256);
    assert.deepEqual(view.unmapped, { audio: ['take.flac'], other: ['photo.jpg'] });
    assert.deepEqual(writes, []);
});

test('song.json overrides the folder names, names a loose recording, and its tab entry labels the score', async () => {
    const sha = await sha256(u8('score'));
    const s = await open({ 'Band/Album/AC_DC Live/a.gp5': 'score', 'Band/Album/AC_DC Live/back.flac': 'audio' });
    await saveSongJson(s, 'Band/Album/AC_DC Live', { base: null, next: {
        ...newSongJson(), song: { title: 'AC/DC Live' }, pinned: true, tabs: { [sha]: { label: 'Lead' } },
        recordings: [{ id: 'bk', role: 'backing', sources: [{ type: 'file', path: 'back.flac', size: 5 }] }], selected: { backing: 'bk' }, ignored: ['x.txt'],
    } });
    await s.write('Band/Album/AC_DC Live/x.txt', u8('t'));
    const { view } = await load(s, 'Band/Album/AC_DC Live');
    assert.equal(view.title, 'AC/DC Live');
    assert.equal(view.pinned, true);
    assert.equal(view.scores[0].label, 'Lead');
    assert.deepEqual(view.recordings.map((r) => [r.id, r.role]), [['bk', 'backing']]);
    assert.deepEqual(view.selected, { backing: 'bk' });
    assert.deepEqual(view.unmapped, { audio: [], other: [] }, 'the named audio is mapped and the ignored file is hidden');
    assert.deepEqual(view.missing, []);
});

test('a song.json entry whose audio file is gone is reported missing, and a stale selected is reported, not rewritten', async () => {
    const s = await open({ [`${F}/a.gp5`]: 'x' });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), recordings: [{ id: 'bk', role: 'backing', sources: [{ type: 'file', path: 'gone.flac' }] }], selected: { original: 'nope' } } });
    const { view } = await load(s);
    assert.deepEqual(view.missing, [{ recording: 'bk', path: 'gone.flac' }]);
    assert.ok(view.problems.some((p) => p.code === 'selected-unknown-recording' && p.id === 'nope'));
});

const pack = (over = {}) => ({
    id: 'p1', scores: [{ id: 's1', sha256: 'f'.repeat(64), format: 'gp5', path: 'score/a.gp5', alternates: [] }],
    recordings: [{ id: 'r1', role: 'original', label: 'Studio', sources: [{ type: 'youtube', videoId: 'abc123abc12' }], sync: { s1: JSON.parse(syncFile(P(0, 1000))) } }],
    warnings: [], ...over,
});

test('packs with different ids in one folder are one song, and the same score hash is one score', async () => {
    const s = await open({ [`${F}/a.mpak`]: 'x', [`${F}/b.mpak`]: 'y' });
    const a = pack();
    const b = pack({ id: 'p2', scores: [{ id: 'main', sha256: 'f'.repeat(64), format: 'gp5', path: 'score/b.gp5' }, { id: 'bass', sha256: '9'.repeat(64), format: 'gp5', path: 'score/bass.gp5' }], recordings: [] });
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': a, 'b.mpak': b }) });
    assert.deepEqual(view.packIds.sort(), ['p1', 'p2']);
    assert.equal(view.scores.length, 2);
    const shared = view.scores.find((x) => x.sha256 === 'f'.repeat(64));
    assert.deepEqual(shared.sources.map((x) => x.pack), ['a.mpak', 'b.mpak']);
});

test('a loose score with the same sha256 as a pack score is the same score', async () => {
    const sha = await sha256(u8('same bytes'));
    const s = await open({ [`${F}/a.mpak`]: 'x', [`${F}/copy.gp5`]: 'same bytes' });
    const a = pack({ scores: [{ id: 's1', sha256: sha, format: 'gp5', path: 'score/a.gp5' }] });
    a.recordings = [];
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': a }) });
    assert.equal(view.scores.length, 1);
    assert.deepEqual(view.scores[0].sources.map((x) => x.kind), ['pack', 'loose']);
});

test('the same YouTube video in two packs is one recording with its sync files; identical points are one sync', async () => {
    const s = await open({ [`${F}/a.mpak`]: 'x', [`${F}/b.mpak`]: 'y' });
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': pack(), 'b.mpak': pack({ id: 'p2' }) }) });
    assert.equal(view.recordings.length, 1);
    assert.equal(view.recordings[0].syncs.length, 1);
    assert.equal(view.recordings[0].syncs[0].origins.length, 2, 'both origins are listed');
    assert.equal(view.recordings[0].alternateSyncOf, null);
});

test('two sync files that disagree keep both recordings, no newest wins', async () => {
    const s = await open({ [`${F}/a.mpak`]: 'x', [`${F}/b.mpak`]: 'y' });
    const b = pack({ id: 'p2' });
    b.recordings[0].sync.s1 = JSON.parse(syncFile(P(0, 1200)));
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': pack(), 'b.mpak': b }) });
    assert.equal(view.recordings.length, 2);
    const [main, alt] = view.recordings;
    assert.equal(alt.alternateSyncOf, main.id);
    assert.deepEqual(alt.sources, main.sources);
    assert.equal(main.syncs[0].data.points[1].timeMs, 1000);
    assert.equal(alt.syncs[0].data.points[1].timeMs, 1200);
    assert.notEqual(main.id, alt.id);
});

test('song.json plus sync/ files: the named sync file joins the pack recording of the same video, song.json picks win', async () => {
    const sha = 'f'.repeat(64);
    const s = await open({ [`${F}/a.mpak`]: 'x', [`${F}/sync/yt-abc.3f9a.json`]: syncFile(P(0, 1000)), [`${F}/sync/stray.json`]: syncFile(P(0, 5)) });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(),
        recordings: [{ id: 'yt-abc123abc12', role: 'original', label: 'My pick', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] }],
        sync: [{ recording: 'yt-abc123abc12', score: sha, file: 'sync/yt-abc.3f9a.json' }], selected: { original: 'yt-abc123abc12' } } });
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': pack() }) });
    assert.equal(view.recordings.length, 1);
    assert.equal(view.recordings[0].id, 'yt-abc123abc12');
    assert.equal(view.recordings[0].label, 'My pick');
    assert.equal(view.recordings[0].syncs[0].origins.length, 2);
    assert.deepEqual(view.unnamedSync, ['sync/stray.json'], 'a sync file song.json does not name is listed, not used');
    assert.deepEqual(view.selected, { original: 'yt-abc123abc12' });
});

test('a recording id with a colon is kept exactly as given', async () => {
    const s = await open({ [`${F}/a.gp5`]: 'x' });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), recordings: [{ id: 'yt:abc123abc12', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] }], selected: { original: 'yt:abc123abc12' } } });
    const { view } = await load(s);
    assert.equal(view.recordings[0].id, 'yt:abc123abc12');
    assert.deepEqual(view.selected, { original: 'yt:abc123abc12' });
});

test('removed hides what a pack provides, and nothing is removed from the pack', async () => {
    const s = await open({ [`${F}/a.mpak`]: 'x' });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), removed: ['f'.repeat(64), 'yt:abc123abc12'] } });
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': pack() }) });
    assert.deepEqual(view.scores, []);
    assert.deepEqual(view.recordings, []);
    assert.deepEqual(view.hidden, { scores: ['f'.repeat(64)], recordings: ['r1'] });
});

test('a re-saved score orphans its tab entry and sync file, which are listed and not carried over', async () => {
    const s = await open({ [`${F}/a.gp5`]: 'edited score', [`${F}/sync/r.json`]: syncFile(P(0)) });
    const oldSha = 'd'.repeat(64);
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), tabs: { [oldSha]: { label: 'old' } },
        recordings: [{ id: 'r', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] }], sync: [{ recording: 'r', score: oldSha, file: 'sync/r.json' }] } });
    const { view } = await load(s);
    assert.deepEqual(view.orphaned.tabs, [oldSha]);
    assert.equal(view.orphaned.sync.length, 1);
    assert.equal(view.recordings[0].syncs.length, 0);
});

test('a bar sync made for the default tab reads through to the other tabs', async () => {
    const view = buildSongView({
        path: F, files: [], parts: { scores: ['a.gp5', 'b.gp5'], audio: [], other: [], sync: [], mpak: [] },
        scoreHashes: { 'a.gp5': 'a'.repeat(64), 'b.gp5': 'b'.repeat(64) },
        songJson: { doc: { ...newSongJson(), defaultTab: 'a'.repeat(64), recordings: [{ id: 'r', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] }], sync: [{ recording: 'r', score: 'a'.repeat(64), file: 'sync/r.json' }] }, problems: [] },
        syncData: { 'sync/r.json': JSON.parse(syncFile(P(0, 500))) },
    });
    assert.equal(syncFor(view, 'r', 'a'.repeat(64)).borrowedFrom, undefined);
    assert.equal(syncFor(view, 'r', 'b'.repeat(64)).borrowedFrom, 'a'.repeat(64));
    assert.equal(syncFor(view, 'nope', 'b'.repeat(64)), null);
});

test('an unreadable pack still lets the folder list its other parts', async () => {
    const s = await open({ [`${F}/bad.mpak`]: 'not a zip', [`${F}/a.gp5`]: 'x' });
    const { view } = await load(s, F, { readPack: fakeReader({}) });
    assert.equal(view.scores.length, 1);
    assert.ok(view.problems.some((p) => p.code === 'pack-unreadable' && p.pack === 'bad.mpak'));
});

test('the song view is cached by fingerprint: an unchanged folder is not read again', async () => {
    const s = await open({ [`${F}/a.mpak`]: 'x', [`${F}/sync/r.json`]: syncFile(P(0)) });
    await saveSongJson(s, F, { base: null, next: newSongJson() });
    let packReads = 0;
    const readPack = async () => { packReads++; return pack(); };
    const cache = new Map();
    const first = await load(s, F, { readPack, cache });
    assert.equal(first.fromCache, false);
    const r2 = await reconcile(s, { state: first.r.state });
    const second = await loadSongView(s, r2.roots.find((x) => x.path === F), { readPack, cache });
    assert.equal(second.fromCache, true);
    assert.equal(packReads, 1);
    await updateSongJson(s, F, (d) => { d.pinned = true; });
    const r3 = await reconcile(s, { state: r2.state });
    const third = await loadSongView(s, r3.roots.find((x) => x.path === F), { readPack, cache });
    assert.equal(third.fromCache, false);
    assert.equal(third.view.pinned, true);
});

test('a real .mpak is read by range requests (the tail, not the whole file) through the default reader', async () => {
    const score = u8('e|---0---|');
    const audio = new Uint8Array(400000).map((_, i) => i % 251);
    const scoreSha = await sha256(score);
    const sync = u8(syncFile(P(0, 900), { recording: 'r1', score: 'main' }));
    const manifest = {
        format: 'mpak', version: 1, id: 'real-1', song: { title: 'T', artist: 'A' },
        scores: [{ id: 'main', path: 'score/a.gp5', format: 'gp5', sha256: scoreSha, size: score.length }],
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'audio/a.bin', size: audio.length, sha256: await sha256(audio) }, { type: 'youtube', videoId: 'abc123abc12' }], sync: { main: 'sync/r1.json' } }],
        entries: { 'sync/r1.json': { size: sync.length, sha256: await sha256(sync) } },
    };
    const bytes = await concatParts((await buildMpak(manifest, { 'score/a.gp5': score, 'audio/a.bin': audio, 'sync/r1.json': sync })).parts);
    const s = await open({});
    await s.write(`${F}/Tune.mpak`, bytes);
    await s.write(`${F}/live.gp5`, u8('e|---0---|'));
    let bigReads = 0;
    const read = s.read.bind(s);
    s.read = async (p, o) => { const out = await read(p, o); if (p.endsWith('.mpak') && out.length > bytes.length / 2) bigReads++; return out; };
    const { view } = await load(s, F, { readPack: createPackSummaryReader() });
    assert.equal(bigReads, 0, 'no read of more than half the archive: the audio is never fetched');
    assert.deepEqual(view.packIds, ['real-1']);
    assert.equal(view.scores.length, 1, 'the loose copy of the same score is one score');
    assert.equal(view.scores[0].sources.length, 2);
    assert.equal(view.recordings[0].syncs[0].points, 2);
    assert.equal(view.recordings[0].sources.length, 2);
    assert.deepEqual(view.missing, [], 'audio inside the pack is the pack\'s own file, not a missing one');
});

test('a book slice finds its PDF in the parent folder by sha256 and reports a missing one', async () => {
    const pdf = u8('%PDF fake book');
    const sha = await sha256(pdf);
    const B = 'Band/Album/Books/Fake Book';
    const s = await open({ [`${B}/fake.pdf`]: pdf });
    await saveBookJson(s, B, { base: null, next: { ...newBookJson(), pdfs: { [sha]: { label: 'Vol 1', pages: 300 } } } });
    await saveSongJson(s, `${B}/Blackbird`, { base: null, next: { ...newSongJson(), song: { artist: 'The Beatles', album: 'White Album' }, tabs: { [sha]: { book: sha, startPage: 41, endPage: 43 } } } });
    await saveSongJson(s, `${B}/Gone`, { base: null, next: { ...newSongJson(), song: { artist: 'X', album: 'Y' }, tabs: { ['e'.repeat(64)]: { book: 'e'.repeat(64), startPage: 1, endPage: 2 } } } });
    const r = await reconcile(s, { hashFile: hashFile(s) });
    const bookRoot = r.roots.find((x) => x.path === B);
    const slice = await loadSongView(s, r.roots.find((x) => x.path === `${B}/Blackbird`), { bookRoot, hashFile: hashFile(s), hashes: r.state.hashes });
    assert.deepEqual([slice.view.artist, slice.view.album, slice.view.title], ['The Beatles', 'White Album', 'Blackbird']);
    assert.deepEqual(slice.view.scores[0].sources, [{ kind: 'book', book: B, pdf: 'fake.pdf' }]);
    assert.deepEqual(slice.view.scores[0].bookRange, { startPage: 41, endPage: 43, pdfFound: true });
    const none = await loadSongView(s, r.roots.find((x) => x.path === `${B}/Gone`), { bookRoot, hashes: r.state.hashes });
    assert.ok(none.view.problems.some((p) => p.code === 'slice-needs-artist-and-album') === false);
    const lost = (await loadSongView(s, { ...r.roots.find((x) => x.path === `${B}/Blackbird`), fingerprint: 'x' }, { bookRoot: { ...bookRoot, parts: { ...bookRoot.parts, scores: [], pdfs: [] } } })).view;
    assert.ok(lost.problems.some((p) => p.code === 'book-pdf-missing'));
});

test('a book folder is merged like a song from its non-PDF files; its PDFs are the book\'s, not scores', async () => {
    const pdf = u8('%PDF the book');
    const sha = await sha256(pdf);
    const B = 'Band/Album/Books/Fake Book';
    const s = await open({ [`${B}/fake.pdf`]: pdf, [`${B}/Tune.gp5`]: 'score', [`${B}/take.flac`]: 'audio', [`${B}/photo.jpg`]: 'img' });
    await saveBookJson(s, B, { base: null, next: { ...newBookJson(), pdfs: { [sha]: { label: 'Vol 1' } } } });
    await saveSongJson(s, `${B}/Blackbird`, { base: null, next: { ...newSongJson(), song: { artist: 'The Beatles', album: 'White Album' }, tabs: { [sha]: { book: sha, startPage: 1, endPage: 2 } } } });
    const r = await reconcile(s, { hashFile: hashFile(s) });
    const bookRoot = r.roots.find((x) => x.path === B);
    const { view } = await loadSongView(s, bookRoot, { hashes: r.state.hashes });
    assert.equal(view.kind, 'book');
    assert.deepEqual(view.pdfs, ['fake.pdf']);
    assert.equal(view.hasBookJson, true);
    assert.deepEqual([view.artist, view.album, view.title], ['Band', 'Album', 'Fake Book']);
    assert.deepEqual(view.scores.map((x) => x.format), ['gp5'], 'only the score is a tab');
    assert.deepEqual(view.unmapped, { audio: ['take.flac'], other: ['photo.jpg'] });
    assert.ok(!view.problems.some((p) => p.code === 'nothing-usable'));
    // the child folder is still a slice that finds the PDF
    const slice = await loadSongView(s, r.roots.find((x) => x.path === `${B}/Blackbird`), { bookRoot, hashFile: hashFile(s), hashes: r.state.hashes });
    assert.equal(slice.view.scores[0].bookRange.pdfFound, true);
});

test('a book with only its PDF has nothing usable to complain about', async () => {
    const s = await open({ 'A/B/Books/K/k.pdf': '%PDF', 'A/B/Books/K/book.json': '{"format":"x"}' });
    const r = await reconcile(s, { hashFile: hashFile(s) });
    const { view } = await loadSongView(s, r.roots.find((x) => x.path === 'A/B/Books/K'), {});
    assert.deepEqual(view.scores, []);
    assert.deepEqual(view.pdfs, ['k.pdf']);
    assert.ok(!view.problems.some((p) => p.code === 'nothing-usable'));
});

// ---- tab folders (a folder per score) ----
const tf = async (score = 'lead score') => ({ sha: await sha256(u8(score)) });
const mapping = (points, extra = {}) => JSON.stringify({ version: 1, recording: 'yt-abc123abc12', anchorType: 'bar', points, ...extra });
const ytRec = { id: 'yt-abc123abc12', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] };

test('a tab folder\'s score is a tab of the song and its sync/ files are that score\'s mappings, with no song.json naming them', async () => {
    const { sha } = await tf();
    const s = await open({ [`${F}/Lead/Lead.gp5`]: 'lead score', [`${F}/Lead/sync/yt-abc123abc12.json`]: mapping(P(0, 1000), { scoreSha256: sha }) });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), recordings: [ytRec] } });
    const { view } = await load(s);
    assert.equal(view.scores.length, 1);
    assert.equal(view.scores[0].sha256, sha);
    assert.equal(view.scores[0].folder, 'Lead');
    assert.deepEqual(view.scores[0].sources, [{ kind: 'tab-folder', dir: 'Lead', path: 'Lead/Lead.gp5' }]);
    assert.notEqual(view.scores[0].mappingStale, true);
    const sy = syncFor(view, 'yt-abc123abc12', sha);
    assert.equal(sy.points, 2);
    assert.deepEqual(sy.origins, [{ kind: 'tab-folder', dir: 'Lead', file: 'Lead/sync/yt-abc123abc12.json' }]);
    assert.deepEqual(view.unnamedSync, []);
    assert.deepEqual(view.unmapped.other, []);
});

test('the same score as a loose file, in a tab folder and in a pack is one score', async () => {
    const { sha } = await tf();
    const s = await open({ [`${F}/song.json`]: JSON.stringify(newSongJson()), [`${F}/a.mpak`]: 'x', [`${F}/Loose.gp5`]: 'lead score', [`${F}/Lead/Lead.gp5`]: 'lead score' });
    const a = pack({ scores: [{ id: 's1', sha256: sha, format: 'gp5', path: 'score/a.gp5' }] });
    a.recordings = [];
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': a }) });
    assert.equal(view.scores.length, 1);
    assert.deepEqual(view.scores[0].sources.map((x) => x.kind), ['pack', 'loose', 'tab-folder']);
});

test('a mapping that records another score sha256 marks the tab mappingStale; the mapping is still used and nothing is written', async () => {
    const { sha } = await tf();
    const s = await open({ [`${F}/Lead/Lead.gp5`]: 'lead score', [`${F}/Lead/sync/yt-abc123abc12.json`]: mapping(P(0, 1000), { scoreSha256: 'a'.repeat(64) }) });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), recordings: [ytRec] } });
    const writes = [];
    for (const op of ['write', 'delete', 'move']) { const f = s[op].bind(s); s[op] = (...a) => { writes.push(op); return f(...a); }; }
    const { view } = await load(s);
    assert.equal(view.scores[0].mappingStale, true);
    const sy = syncFor(view, 'yt-abc123abc12', sha);
    assert.equal(sy.stale, true);
    assert.equal(sy.points, 2, 'still used');
    assert.equal(sy.origins[0].recordedScore, 'a'.repeat(64));
    assert.deepEqual(view.orphaned, { tabs: [], sync: [] });
    assert.deepEqual(writes, []);
});

test('a mapping that records no sha256, or the matching one, is not stale', async () => {
    const { sha } = await tf();
    const s = await open({ [`${F}/Lead/Lead.gp5`]: 'lead score', [`${F}/Lead/sync/yt-abc123abc12.json`]: mapping(P(0, 1000)), [`${F}/Bass/Bass.gp5`]: 'bass score', [`${F}/Bass/sync/yt-abc123abc12.json`]: mapping(P(0, 500), { scoreSha256: await sha256(u8('bass score')) }) });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), recordings: [ytRec] } });
    const { view } = await load(s);
    assert.equal(view.scores.length, 2);
    assert.ok(view.scores.every((x) => !x.mappingStale));
    assert.equal(syncFor(view, 'yt-abc123abc12', sha).data.points[1].timeMs, 1000);
});

test('tabs in song.json may be keyed by tab folder name or by sha256, and defaultTab may be either', async () => {
    const { sha } = await tf();
    const bass = await sha256(u8('bass score'));
    const s = await open({ [`${F}/Lead/Lead.gp5`]: 'lead score', [`${F}/Bass/Bass.gp5`]: 'bass score' });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), tabs: { Lead: { label: 'Lead guitar' }, [bass]: { label: 'Bass line' }, Gone: { label: 'x' } }, defaultTab: 'Bass' } });
    const { view } = await load(s);
    assert.equal(view.scores.find((x) => x.sha256 === sha).label, 'Lead guitar');
    assert.equal(view.scores.find((x) => x.sha256 === bass).label, 'Bass line');
    assert.equal(view.defaultTab, bass, 'a folder-name defaultTab resolves to the score sha256');
    assert.deepEqual(view.orphaned.tabs, ['Gone']);
    assert.ok(!view.problems.some((p) => p.code === 'default-tab-unknown'));
});

test('a tab folder mapping for an unknown recording is orphaned, an unreadable one is a problem, and one matches a pack recording by id', async () => {
    const { sha } = await tf();
    const s = await open({ [`${F}/song.json`]: JSON.stringify(newSongJson()), [`${F}/a.mpak`]: 'x', [`${F}/Lead/Lead.gp5`]: 'lead score', [`${F}/Lead/sync/nope.json`]: mapping(P(0, 5), { recording: 'nope' }), [`${F}/Lead/sync/bad.json`]: '{"version":2}', [`${F}/Lead/sync/r1.json`]: mapping(P(0, 7), { recording: 'r1' }) });
    const a = pack({ scores: [{ id: 's1', sha256: sha, format: 'gp5', path: 'score/a.gp5' }] });
    a.recordings[0].sync = {};
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': a }) });
    assert.deepEqual(view.orphaned.sync.map((o) => [o.file, o.reason]), [['Lead/sync/nope.json', 'unknown-recording']]);
    assert.ok(view.problems.some((p) => p.code === 'sync-file-unreadable' && p.file === 'Lead/sync/bad.json'));
    assert.equal(syncFor(view, 'r1', sha).data.points[1].timeMs, 7);
});

test('a tab folder mapping that disagrees with the song-level one keeps both; the tab folder\'s stays on the recording', async () => {
    const { sha } = await tf();
    const s = await open({ [`${F}/Lead/Lead.gp5`]: 'lead score', [`${F}/Lead/sync/yt-abc123abc12.json`]: mapping(P(0, 1000)), [`${F}/sync/old.json`]: mapping(P(0, 1300)) });
    await saveSongJson(s, F, { base: null, next: { ...newSongJson(), recordings: [ytRec], sync: [{ recording: 'yt-abc123abc12', score: sha, file: 'sync/old.json' }] } });
    const { view } = await load(s);
    assert.equal(view.recordings.length, 2);
    assert.equal(view.recordings[0].syncs[0].data.points[1].timeMs, 1000);
    assert.equal(view.recordings[1].alternateSyncOf, view.recordings[0].id);
});

// ---- metadata-only songs ----
test('a song.json with song facts (title, artist or album) and no file is usable; a bare song.json and an empty-facts one are still flagged', async () => {
    const doc = (song) => JSON.stringify({ format: 'majestictab_song', version: 1, ...(song ? { song } : {}) });
    const s = await open({
        'A/B/Facts/song.json': doc({ title: 'Real: Title' }), 'A/B/Artist only/song.json': doc({ artist: 'X' }), 'A/B/Album only/song.json': doc({ album: 'Y' }),
        'A/B/Bare/song.json': doc(null), 'A/B/Year only/song.json': doc({ year: 1999 }), 'A/B/Blank/song.json': doc({ title: '  ', artist: '' }),
    });
    const r = await reconcile(s, { hashFile: hashFile(s) });
    const flagged = {};
    for (const root of r.roots) flagged[root.path] = (await loadSongView(s, root, {})).view.problems.some((p) => p.code === 'nothing-usable');
    assert.deepEqual(flagged, { 'A/B/Facts': false, 'A/B/Artist only': false, 'A/B/Album only': false, 'A/B/Bare': true, 'A/B/Year only': true, 'A/B/Blank': true });
});

test('a pack with a nested stem layer and stemsComplete sets stemDefault and inherits sync from its mix', async () => {
    const s = await open({ [`${F}/a.mpak`]: 'x' });
    const a = pack({
        recordings: [{
            id: 'mix', role: 'original', label: 'Full mix', stemsComplete: true,
            sources: [{ type: 'file', path: 'audio/mix.mp3', sha256: 'a'.repeat(64), size: 1000 }],
            sync: { s1: JSON.parse(syncFile(P(0, 100))) },
            stems: [
                { id: 'vocals', label: 'Vocals', stem: { instrument: 'vocals' }, sources: [{ type: 'file', path: 'audio/vocals.mp3', sha256: 'b'.repeat(64), size: 500 }] },
                { id: 'guitar', label: 'Guitar', stem: { instrument: 'guitar' }, sources: [{ type: 'file', path: 'audio/guitar.mp3', sha256: 'c'.repeat(64), size: 600 }] },
            ],
        }],
    });
    const { view } = await load(s, F, { readPack: fakeReader({ 'a.mpak': a }) });
    assert.deepEqual(view.recordings.map((r) => [r.id, r.role, r.stemOf ?? null]), [['mix', 'original', null], ['vocals', 'stem', 'mix'], ['guitar', 'stem', 'mix']]);
    assert.equal(view.stemDefault?.lead, 'vocals');
    assert.deepEqual(view.stemDefault?.parts, [
        { id: 'vocals', label: 'Vocals', instrument: 'vocals' },
        { id: 'guitar', label: 'Guitar', instrument: 'guitar' },
    ]);
    assert.equal(syncFor(view, view.stemDefault.lead, view.scores[0].sha256)?.data.points[1].timeMs, 100);
});

test('a pack sync that is a list of bar times is kept raw at scan time and placed lazily by resolveBarTimeSyncs', async () => {
    const { resolveBarTimeSyncs } = await import('../src/storage/barTimeSyncs.js');
    const score = u8('not read: the played bars are given');
    const sync = u8(JSON.stringify({ version: 1, recording: 'r1', score: 'main', anchorType: 'bar', points: [1.5, 3] }));
    const manifest = {
        format: 'mpak', version: 1, id: 'times-1', song: { title: 'Tune' },
        scores: [{ id: 'main', path: 'score/a.gp', format: 'gp', sha256: await sha256(score), size: score.length }],
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'youtube', videoId: 'abcdefghijk' }], sync: { main: 'sync/r1.json' } }],
        entries: { 'sync/r1.json': { size: sync.length, sha256: await sha256(sync) } },
    };
    const bytes = concatParts((await buildMpak(manifest, new Map([['score/a.gp', score], ['sync/r1.json', sync]]))).parts);
    const read = async (playedBars) => {
        const s = createMemoryStore();
        await s.write(`${F}/a.mpak`, bytes);
        const { view } = await load(s, F, { readPack: createPackSummaryReader() });
        assert.deepEqual(view.recordings[0].syncs[0].data.points, [1.5, 3], 'scan keeps raw bar times');
        await resolveBarTimeSyncs(view, async () => score, { readPlayedBars: async () => playedBars });
        return view.recordings[0].syncs;
    };
    const syncs = await read([{ barIndex: 0, occurrence: 0 }, { barIndex: 0, occurrence: 1 }]);
    assert.deepEqual(syncs[0].data.points, [{ timeMs: 1500, bar: 0, occurrence: 0, pos: 0 }, { timeMs: 3000, bar: 0, occurrence: 1, pos: 0 }]);
    assert.deepEqual(await read([{ barIndex: 0, occurrence: 0 }]), [], 'more times than bars: left out');
});
