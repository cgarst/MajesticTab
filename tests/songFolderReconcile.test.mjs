// Reconcile against memoryStore (stage 4): classification, the per-song cache, outside renames, flags, and that it never writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { reconcile } from '../src/storage/songFolderReconcile.js';

const u8 = (s) => (typeof s === 'string' ? new TextEncoder().encode(s) : s);
async function tree(files, opts) {
    const s = createMemoryStore(opts);
    await s.open({ create: true });
    for (const [p, c] of Object.entries(files)) await s.write(p, u8(c));
    return s;
}
// count calls and forbid writes
function watch(store) {
    const calls = { list: 0, stat: 0, read: 0, changesSince: 0, writes: 0 };
    for (const op of ['list', 'stat', 'read']) { const f = store[op].bind(store); store[op] = (...a) => { calls[op]++; return f(...a); }; }
    if (store.changesSince) { const f = store.changesSince.bind(store); store.changesSince = (...a) => { calls.changesSince++; return f(...a); }; }
    for (const op of ['write', 'delete', 'move']) if (store[op]) { const f = store[op].bind(store); store[op] = (...a) => { calls.writes++; return f(...a); }; }
    return calls;
}
const byPath = (r) => Object.fromEntries(r.roots.map((x) => [x.path, x]));

test('a hand-dropped folder with no song.json is a usable song, and nothing is written', async () => {
    const s = await tree({ 'Band/Album/Tune/Tune.gp5': 'score', 'Band/Album/Tune/backing.flac': 'audio', 'profile.json': '{}' });
    const calls = watch(s);
    const r = await reconcile(s);
    assert.deepEqual(r.songs, ['Band/Album/Tune']);
    const tune = byPath(r)['Band/Album/Tune'];
    assert.equal(tune.marked, false);
    assert.deepEqual(tune.parts.scores, ['Tune.gp5']);
    assert.deepEqual(tune.parts.audio, ['backing.flac']);
    assert.equal(calls.writes, 0);
    assert.equal(calls.read, 0, 'reconcile reads no file by itself');
    assert.equal(r.counts.reservedFiles, 1, 'profile.json is a reserved top-level name');
});

test('folders are classified: song.json, book.json, content, both markers, containers, reserved trees', async () => {
    const s = await tree({
        'A/B/Marked/song.json': '{}',
        'A/B/Content/x.mpak': 'p',
        'A/B/Both/song.json': '{}', 'A/B/Both/book.json': '{}', 'A/B/Both/y.gp5': 's',
        'A/B/Books/Fake Book/book.json': '{}', 'A/B/Books/Fake Book/fake.pdf': 'pdf',
        'A/B/Books/Fake Book/Blackbird/song.json': '{}',
        'A/B/Books/Fake Book/Yesterday/song.json': '{}',
        'A/B/loose.flac': 'a',
        'packs/p1/manifest.json': '{}', '_library/setlists/a.json': '{}', 'soundfonts/f.sf2': 'x',
    });
    const r = await reconcile(s);
    const m = byPath(r);
    assert.deepEqual(Object.keys(m).sort(), ['A/B/Books/Fake Book', 'A/B/Books/Fake Book/Blackbird', 'A/B/Books/Fake Book/Yesterday', 'A/B/Both', 'A/B/Content', 'A/B/Marked']);
    assert.equal(m['A/B/Marked'].kind, 'song');
    assert.equal(m['A/B/Content'].kind, 'song');
    assert.equal(m['A/B/Books/Fake Book'].kind, 'book');
    assert.equal(m['A/B/Books/Fake Book/Blackbird'].parentBook, 'A/B/Books/Fake Book');
    assert.equal(m['A/B/Both'].kind, 'both-markers');
    assert.ok(m['A/B/Both'].flags.some((f) => f.code === 'both-markers'));
    assert.deepEqual(r.songs.sort(), ['A/B/Books/Fake Book/Blackbird', 'A/B/Books/Fake Book/Yesterday', 'A/B/Content', 'A/B/Marked']);
    assert.deepEqual(r.books, ['A/B/Books/Fake Book']);
    assert.deepEqual(r.unfiled.map((u) => u.path), ['A/B/loose.flac'], 'a file above song level is unfiled');
    assert.equal(r.counts.reservedFiles, 3);
    assert.equal(m['A/B/Books/Fake Book'].files.length, 2, 'a book owns its own files, not its slices');
});

test('sync/ and a directory-form pack belong to their song; another folder inside a song is flagged as nested', async () => {
    const s = await tree({
        'A/B/S/song.json': '{}', 'A/B/S/sync/yt-abc.json': '{}',
        'A/B/S/old/manifest.json': '{}', 'A/B/S/old/score/a.gp5': 's',
        'A/B/S/extras/more.gp5': 'm', 'A/B/S/extras/other.gp5': 'o',   // two scores, so not a tab folder
    });
    const r = await reconcile(s);
    assert.deepEqual(r.songs, ['A/B/S']);
    const song = byPath(r)['A/B/S'];
    assert.deepEqual(song.parts.sync, ['sync/yt-abc.json']);
    assert.deepEqual(song.parts.packDirs, ['old']);
    assert.deepEqual(song.flags.filter((f) => f.code === 'nested-folder'), [{ code: 'nested-folder', dir: 'extras' }]);
    assert.deepEqual(song.parts.other, ['extras/more.gp5', 'extras/other.gp5']);
});

test('text files are scores: a stray .txt, .abc or .atex makes a song; the extension list can be narrowed', async () => {
    const s = await tree({ 'A/B/OnlyText/notes.txt': 't', 'A/B/Abc/tune.abc': 'x' });
    assert.deepEqual((await reconcile(s)).songs.sort(), ['A/B/Abc', 'A/B/OnlyText']);
    assert.deepEqual((await reconcile(s, { scoreExtensions: ['pdf'] })).songs, []);
});

test('invisible files never change a song and never count as files', async () => {
    const s = await tree({ 'A/B/S/a.gp5': 's', 'A/B/S/.DS_Store': 'x', 'A/B/S/b.flac.part': 'p', 'A/B/S/._a.gp5': 'x' });
    const r = await reconcile(s);
    assert.deepEqual(byPath(r)['A/B/S'].files.map((f) => f.rel), ['a.gp5']);
    assert.equal(r.counts.invisible, 3);
});

test('the cache: an untouched song is unchanged, a changed one is not, and only the changed one is hashed', async () => {
    const s = await tree({ 'A/B/One/one.gp5': 'one', 'A/B/Two/two.gp5': 'two' });
    const hashed = [];
    const hashFile = async (path) => { hashed.push(path); return `h(${path})`; };
    const first = await reconcile(s, { hashFile });
    assert.deepEqual(first.changed.sort(), ['A/B/One', 'A/B/Two']);
    assert.deepEqual(hashed.sort(), ['A/B/One/one.gp5', 'A/B/Two/two.gp5']);
    assert.equal(byPath(first)['A/B/One'].scoreHashes['one.gp5'], 'h(A/B/One/one.gp5)');
    hashed.length = 0;
    const quiet = await reconcile(s, { state: first.state, hashFile });
    assert.deepEqual(quiet.changed, []);
    assert.deepEqual(hashed, []);
    await s.write('A/B/Two/two.gp5', u8('two changed'));
    const next = await reconcile(s, { state: quiet.state, hashFile });
    assert.deepEqual(next.changed, ['A/B/Two']);
    assert.deepEqual(hashed, ['A/B/Two/two.gp5']);
    assert.equal(Object.keys(next.state.hashes).length, 2, 'stale hash entries are dropped');
});

test('with a change feed a quiet store costs no list; without one it costs a list; both give the same answer', async () => {
    for (const changeFeed of [true, false]) {
        const s = await tree({ 'A/B/S/a.gp5': 's', 'A/B/T/b.gp5': 't' }, { capabilities: { changeFeed } });
        const calls = watch(s);
        const first = await reconcile(s);
        assert.equal(first.fullListing, true);
        calls.list = 0;
        const quiet = await reconcile(s, { state: first.state });
        assert.equal(calls.list, changeFeed ? 0 : 1, `changeFeed=${changeFeed}`);
        assert.deepEqual(quiet.changed, []);
        await s.write('A/B/S/c.flac', u8('c'));
        await s.delete('A/B/T/b.gp5');
        calls.writes = 0;
        const next = await reconcile(s, { state: quiet.state });
        assert.deepEqual(next.changed, ['A/B/S']);
        assert.deepEqual(next.removed, ['A/B/T']);
        assert.deepEqual(byPath(next)['A/B/S'].parts.audio, ['c.flac']);
        assert.equal(calls.writes, 0);
    }
});

test('an expired feed token falls back to a full listing', async () => {
    const s = await tree({ 'A/B/S/a.gp5': 's' });
    const first = await reconcile(s);
    await s.write('A/B/S/b.flac', u8('b'));
    s.expireFeed();
    const next = await reconcile(s, { state: first.state });
    assert.equal(next.fullListing, true);
    assert.deepEqual(next.changed, ['A/B/S']);
});

test('a rename made outside the app is found by matching relative file names and sizes', async () => {
    const s = await tree({ 'A/B/Old Name/a.gp5': 'score!', 'A/B/Old Name/b.flac': 'audio', 'A/B/Other/c.gp5': 'cc' });
    const first = await reconcile(s);
    for (const rel of ['a.gp5', 'b.flac']) await s.move(`A/B/Old Name/${rel}`, `A/B/New Name/${rel}`);
    const next = await reconcile(s, { state: first.state });
    assert.deepEqual(next.renames, [{ from: 'A/B/Old Name', to: 'A/B/New Name' }]);
    assert.deepEqual(next.removed, []);
    assert.deepEqual(next.added, []);
});

test('a copy is not a rename, two candidates are not a rename, and a different size is a removal plus an addition', async () => {
    const s = await tree({ 'A/B/S/a.gp5': 'score', 'A/B/T/a.gp5': 'other' });
    const first = await reconcile(s);
    await s.write('A/B/S copy/a.gp5', u8('score'));            // S still exists: a copy
    const copy = await reconcile(s, { state: first.state });
    assert.deepEqual(copy.renames, []);
    assert.deepEqual(copy.added, ['A/B/S copy']);

    const s2 = await tree({ 'A/B/S/a.gp5': 'score' });
    const f2 = await reconcile(s2);
    await s2.move('A/B/S/a.gp5', 'A/B/X/a.gp5');
    await s2.write('A/B/Y/a.gp5', u8('score'));
    const two = await reconcile(s2, { state: f2.state });
    assert.deepEqual(two.renames, [], 'two folders now match the vanished one: ambiguous');
    assert.deepEqual(two.removed, ['A/B/S']);

    const s3 = await tree({ 'A/B/S/a.gp5': 'score' });
    const f3 = await reconcile(s3);
    await s3.delete('A/B/S/a.gp5');
    await s3.write('A/B/R/a.gp5', u8('score2'));
    const diff = await reconcile(s3, { state: f3.state });
    assert.deepEqual(diff.renames, []);
    assert.deepEqual([diff.removed, diff.added], [['A/B/S'], ['A/B/R']]);
});

test('an empty-size folder never matches a rename', async () => {
    const s = await tree({ 'A/B/S/a.gp5': '' });
    const f = await reconcile(s);
    await s.move('A/B/S/a.gp5', 'A/B/Z/a.gp5');
    const n = await reconcile(s, { state: f.state });
    assert.deepEqual(n.renames, []);
});

test('a renamed book and its slices are matched folder by folder', async () => {
    const s = await tree({ 'A/B/Books/Old/book.json': '{"x":1}', 'A/B/Books/Old/fake.pdf': 'pdfpdf', 'A/B/Books/Old/Blackbird/song.json': '{"a":1}', 'A/B/Books/Old/Yesterday/song.json': '{"bbb":1}' });
    const f = await reconcile(s);
    for (const e of await s.list('A/B/Books/Old/')) await s.move(e.path, e.path.replace('/Old/', '/New/'));
    const n = await reconcile(s, { state: f.state });
    assert.deepEqual(n.renames.map((r) => `${r.from} -> ${r.to}`).sort(), [
        'A/B/Books/Old -> A/B/Books/New', 'A/B/Books/Old/Blackbird -> A/B/Books/New/Blackbird', 'A/B/Books/Old/Yesterday -> A/B/Books/New/Yesterday',
    ]);
});

test('case twins: one is shown, the other is hidden and flagged, and neither is touched', async () => {
    const s = await tree({ 'A/B/Song/a.gp5': 'x', 'A/B/song/a.gp5': 'y' });
    const calls = watch(s);
    const r = await reconcile(s);
    const m = byPath(r);
    assert.equal(m['A/B/Song'].hidden, false);
    assert.equal(m['A/B/song'].hidden, true);
    assert.ok(m['A/B/song'].flags.some((f) => f.code === 'case-twin' && f.shown === 'A/B/Song'));
    assert.equal(r.issues.filter((i) => i.code === 'case-twin').length, 1);
    assert.equal(calls.writes, 0);
});

test('hand-made names the layout would not create are flagged, never renamed; a listed name the store refuses is reported and skipped', async () => {
    const s = await tree({ 'A/B/Con/a.gp5': 'x', 'A/B/Fine/a.gp5': 'y' });
    const list = s.list.bind(s);
    s.list = async (p) => [...await list(p), { path: 'A/B/Bad:Name/a.gp5', size: 1, version: 'v', modifiedTime: '2020-01-01T00:00:00Z' }];
    const r = await reconcile(s);
    assert.deepEqual(r.songs, ['A/B/Con', 'A/B/Fine']);
    assert.ok(byPath(r)['A/B/Con'].flags.some((f) => f.code === 'name-problem' && f.names[0].problems.includes('reserved-windows-name')));
    assert.deepEqual(r.issues.filter((i) => i.code === 'unreadable-name').map((i) => i.path), ['A/B/Bad:Name/a.gp5']);
});

test('reconcile reads capabilities, never the provider name', async () => {
    const mk = async (label, rangeRead) => { const s = await tree({ 'A/B/S/a.mpak': 'p' }, { label, capabilities: { rangeRead, changeFeed: false } }); s.location = label; return s; };
    const a = await reconcile(await mk('S3 bucket', true));
    const b = await reconcile(await mk('Google Drive', false));
    assert.equal(a.readPlan.packTail, 'range');
    assert.equal(b.readPlan.packTail, 'whole');
    assert.deepEqual(a.songs, b.songs);
});

test('a book folder with song-like files: PDFs are the book\'s, scores are hashed, audio, packs and sync are classified, child folders are slices', async () => {
    const s = await tree({
        'A/B/Books/K/book.json': '{}', 'A/B/Books/K/k.pdf': 'pdf', 'A/B/Books/K/extra.pdf': 'pdf2',
        'A/B/Books/K/Tune.gp5': 'score', 'A/B/Books/K/take.flac': 'audio', 'A/B/Books/K/pack.mpak': 'zip',
        'A/B/Books/K/sync/rec.json': '{}', 'A/B/Books/K/notes.jpg': 'img',
        'A/B/Books/K/Blackbird/song.json': '{}',
    });
    const calls = watch(s);
    const hashed = [];
    const r = await reconcile(s, { hashFile: async (p) => { hashed.push(p); return `h:${p}`; } });
    const k = byPath(r)['A/B/Books/K'];
    assert.equal(k.kind, 'book');
    assert.deepEqual(k.parts.pdfs, ['extra.pdf', 'k.pdf']);
    assert.deepEqual(k.parts.scores, ['Tune.gp5']);
    assert.deepEqual(k.parts.audio, ['take.flac']);
    assert.deepEqual(k.parts.mpak, ['pack.mpak']);
    assert.deepEqual(k.parts.sync, ['sync/rec.json']);
    assert.deepEqual(k.parts.other, ['notes.jpg']);
    assert.deepEqual(k.flags, []);
    assert.deepEqual(hashed, ['A/B/Books/K/Tune.gp5'], 'the PDFs are not hashed');
    assert.equal(byPath(r)['A/B/Books/K/Blackbird'].parentBook, 'A/B/Books/K');
    assert.equal(calls.writes, 0);
});

test('a PDF in a song folder is still a score (a tab), only a book\'s PDFs are the book\'s', async () => {
    const s = await tree({ 'A/B/Song/s.pdf': 'pdf' });
    const r = await reconcile(s);
    assert.deepEqual(byPath(r)['A/B/Song'].parts.scores, ['s.pdf']);
    assert.deepEqual(byPath(r)['A/B/Song'].parts.pdfs, []);
});

test('a tab folder: one score, no song.json or book.json; its sync/ holds that score\'s mappings; the score is hashed', async () => {
    const s = await tree({
        'A/B/S/song.json': '{}', 'A/B/S/Lead/Lead.gp5': 'lead', 'A/B/S/Lead/sync/yt-abc.json': '{}', 'A/B/S/Lead/sync/yt-def.json': '{}', 'A/B/S/Lead/notes.jpg': 'img',
        'A/B/S/Bass/Bass.gp5': 'bass',
        'A/B/S/Both/a.gp5': 'a', 'A/B/S/Both/b.gp5': 'b',
        'A/B/S/Marked/song.json': '{}', 'A/B/S/Marked/m.gp5': 'm',
        'A/B/S/Empty/readme.jpg': 'r',
        'A/B/S/Deep/D.gp5': 'd', 'A/B/S/Deep/other/x.json': '{}',
        'A/B/S/sync/song-level.json': '{}', 'A/B/S/Loose.gp5': 'loose',
    });
    const calls = watch(s);
    const hashed = [];
    const r = await reconcile(s, { hashFile: async (p) => { hashed.push(p); return `h:${p}`; } });
    assert.deepEqual(r.songs, ['A/B/S'], 'a tab folder is never a song of its own');
    const song = byPath(r)['A/B/S'];
    assert.deepEqual(song.parts.tabFolders, [
        { dir: 'Bass', score: 'Bass/Bass.gp5', sync: [] },
        { dir: 'Deep', score: 'Deep/D.gp5', sync: [] },
        { dir: 'Lead', score: 'Lead/Lead.gp5', sync: ['Lead/sync/yt-abc.json', 'Lead/sync/yt-def.json'] },
    ]);
    assert.deepEqual(song.parts.scores, ['Loose.gp5']);
    assert.deepEqual(song.parts.sync, ['sync/song-level.json'], 'the song-level sync/ keeps working');
    assert.deepEqual(song.flags.filter((f) => f.code === 'nested-folder').map((f) => f.dir), ['Both', 'Deep/other', 'Empty', 'Marked']);
    assert.ok(song.parts.other.includes('Lead/notes.jpg'));
    assert.equal(song.scoreHashes['Lead/Lead.gp5'], 'h:A/B/S/Lead/Lead.gp5');
    assert.equal(song.scoreHashes['Loose.gp5'], 'h:A/B/S/Loose.gp5');
    assert.equal(hashed.includes('A/B/S/Both/a.gp5'), false);
    assert.equal(calls.writes, 0);
});

test('without song.json a folder holding only a score folder is not a song (the score folder is), and a book folder has no tab folders', async () => {
    const s = await tree({ 'A/B/S/Lead/Lead.gp5': 'l', 'A/B/Books/K/book.json': '{}', 'A/B/Books/K/k.pdf': 'p', 'A/B/Books/K/T/t.gp5': 't' });
    const r = await reconcile(s);
    assert.deepEqual(r.songs, ['A/B/Books/K/T', 'A/B/S/Lead'], 'as before: the folder that holds the score is the song');
    assert.deepEqual(byPath(r)['A/B/Books/K'].parts.tabFolders, []);
    assert.equal(byPath(r)['A/B/Books/K/T'].kind, 'song', 'a book\'s child folder is a slice');
});
