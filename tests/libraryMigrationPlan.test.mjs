// Run with: node --test tests/libraryMigrationPlan.test.mjs
// The path-keyed migration planner (src/storage/libraryMigrationPlan.js) on synthetic records. No database, no real data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planLibraryMigration, describeMigrationPlan, pathUsable } from '../src/storage/libraryMigrationPlan.js';
import { layoutNameProblems } from '../src/storage/layoutNames.js';
import { checkStorePath } from '../src/storage/contract.js';

const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
const song = (id, title, artist, album, tabs = [], extra = {}) => ({ id, title, artist, album, tabOptions: tabs, addedAt: Number(id.replace(/\D/g, '')) || 0, ...extra });
const tab = (id, fileStoreId, name, extra = {}) => ({ id, fileStoreId, name, fileType: 'gp', ...extra });
const file = (id, name, size = 10) => ({ id, name, size, type: 'application/octet-stream' });
const dest = (plan, fromId) => plan.moves.filter((m) => m.fromId === fromId).map((m) => m.to);

test('a plain song gets Artist/Album/Title and its tab file moves into it under its own name', () => {
    const plan = planLibraryMigration(deepFreeze({
        songs: [song('s1', 'Blackbird', 'The Beatles', 'The Beatles (White Album)', [tab('t1', 'f1', 'Blackbird.gp5')])],
        storedFiles: [file('f1', 'Blackbird.gp5', 1234)],
    }));
    assert.deepEqual(dest(plan, 'f1'), ['The Beatles/The Beatles (White Album)/Blackbird/Blackbird.gp5']);
    assert.equal(plan.moves[0].op, 'move');
    assert.equal(plan.moves[0].size, 1234);
    assert.deepEqual(plan.songs[0], { songId: 's1', kind: 'song', path: 'The Beatles/The Beatles (White Album)/Blackbird', files: 1, needsSongJson: false, overrides: {} });
    assert.deepEqual([plan.conflicts, plan.unmapped], [[], []]);
});

test('the input is never changed (a frozen snapshot is planned without error)', () => {
    const input = deepFreeze({ songs: [song('s1', 'A', 'B', 'C', [tab('t1', 'f1', 'a.gp')])], storedFiles: [file('f1', 'a.gp')], setlists: [{ id: 'l1', items: [{ id: 'i1', songId: 's1', tabId: 't1' }] }] });
    const before = JSON.stringify(input);
    planLibraryMigration(input);
    assert.equal(JSON.stringify(input), before);
});

test('names are cleaned: slashes, reserved Windows names, trailing dots; the real value goes in overrides', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'Who? Me.', 'AC/DC', 'CON', [tab('t1', 'f1', 'x.gp')])],
        storedFiles: [file('f1', 'x.gp')],
    });
    assert.equal(plan.songs[0].path, 'AC_DC/CON_/Who_ Me/x.gp'.replace('/x.gp', ''));
    assert.deepEqual(plan.songs[0].overrides, { artist: 'AC/DC', album: 'CON', title: 'Who? Me.' });
    assert.equal(plan.songs[0].needsSongJson, true);
    for (const seg of plan.songs[0].path.split('/')) assert.deepEqual(layoutNameProblems(seg, { kind: 'folder' }), []);
});

test('missing artist, album and title use the library words, so nothing moves for them', () => {
    const plan = planLibraryMigration({ songs: [song('s1', '', '', '', [tab('t1', 'f1', 'x.gp')])], storedFiles: [file('f1', 'x.gp')] });
    assert.equal(plan.songs[0].path, 'Unknown Artist/Unknown Album/Untitled Song');
});

test('an artist named like a reserved top-level folder gets an underscore, with the real name in overrides', () => {
    const plan = planLibraryMigration({ songs: [song('s1', 'T', 'Packs', 'A', [tab('t1', 'f1', 'x.gp')])], storedFiles: [file('f1', 'x.gp')] });
    assert.equal(plan.songs[0].path, 'Packs_/A/T');
    assert.equal(plan.songs[0].overrides.artist, 'Packs');
});

test('two records for one title, artist and album are not merged: the later one gets (2) and the plan says so', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'Song', 'A', 'B', [tab('t1', 'f1', 'a.gp')]), song('s2', 'Song', 'A', 'B', [tab('t2', 'f2', 'a.gp')])],
        storedFiles: [file('f1', 'a.gp'), file('f2', 'a.gp')],
    });
    assert.deepEqual(plan.songs.map((s) => s.path), ['A/B/Song', 'A/B/Song (2)']);
    assert.deepEqual(plan.conflicts, [{ kind: 'same-folder', path: 'A/B/Song (2)', songIds: ['s1', 's2'], resolved: 'suffix' }]);
    assert.deepEqual(dest(plan, 'f2'), ['A/B/Song (2)/a.gp']);
});

test('artists that differ only in case share the first spelling and are reported; the real spelling is kept in overrides', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'One', 'ACDC', 'X', []), song('s2', 'Two', 'acdc', 'X', [])],
        storedFiles: [],
    });
    assert.deepEqual(plan.songs.map((s) => s.path), ['ACDC/X/One', 'ACDC/X/Two']);
    assert.equal(plan.conflicts.length, 1);
    assert.equal(plan.conflicts[0].kind, 'case-twin');
    assert.equal(plan.songs[1].overrides.artist, 'acdc');
});

test('two different tabs with one file name get distinct names; two tabs of one stored file share one file', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'S', 'A', 'B', [tab('t1', 'f1', 'tab.gp5'), tab('t2', 'f2', 'Tab.gp5'), tab('t3', 'f1', 'again')])],
        storedFiles: [file('f1', 'tab.gp5'), file('f2', 'Tab.gp5')],
    });
    assert.deepEqual(plan.moves.map((m) => m.to), ['A/B/S/tab.gp5', 'A/B/S/Tab (2).gp5']);
    assert.equal(plan.moves.length, 2);
});

test('a file named like a song folder file (sync, song.json) is made safe', () => {
    const plan = planLibraryMigration({ songs: [song('s1', 'S', 'A', 'B', [tab('t1', 'f1', 'song.json')])], storedFiles: [file('f1', 'song.json')] });
    assert.equal(plan.moves[0].to, 'A/B/S/song.json_');
});

test('a stored file used by two songs is moved once and copied for the other', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'One', 'A', 'B', [tab('t1', 'f1', 'x.gp')]), song('s2', 'Two', 'A', 'B', [tab('t2', 'f1', 'x.gp')])],
        storedFiles: [file('f1', 'x.gp')],
    });
    assert.deepEqual(plan.moves.map((m) => [m.op, m.to]), [['move', 'A/B/One/x.gp'], ['copy', 'A/B/Two/x.gp']]);
});

test('a tab with no stored file, a missing stored file and an unreferenced one are listed and left alone', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'S', 'A', 'B', [tab('t1', null, 'drive tab', { providerId: 'google-drive', driveFileId: 'd1' }), tab('t2', 'gone', 'lost.gp')])],
        storedFiles: [file('orphan', 'old.gp')],
    });
    assert.deepEqual(plan.moves, []);
    assert.deepEqual(plan.unmapped.map((u) => u.kind).sort(), ['stored-file-missing', 'stored-file-unreferenced', 'tab-without-stored-file']);
    assert.equal(plan.unmapped.find((u) => u.kind === 'tab-without-stored-file').providerId, 'google-drive');
    assert.equal(plan.notes.length, 1, 'a song with no file needs a song.json to exist at all');
    assert.equal(plan.songs[0].needsSongJson, true);
});

test('a book: the container PDF goes to Books/<name>, a slice is a folder inside it with its own artist and album', () => {
    const container = song('c1', 'Fake Book', 'Various', 'Real Book', [tab('ct', 'pdf1', 'Real Book.pdf', { fileType: 'pdf' })], { isAlbumTabContainer: true });
    const slice = song('s1', 'Blackbird', 'The Beatles', 'White Album', [tab('t1', 'pdf1', 'Real Book.pdf', { fileType: 'pdf', isAlbumRange: true, startPage: 41, endPage: 43 })]);
    const plan = planLibraryMigration({ songs: [container, slice], storedFiles: [file('pdf1', 'Real Book.pdf', 9e6)] });
    assert.deepEqual(plan.moves.map((m) => [m.op, m.role, m.to]), [['move', 'book-pdf', 'Various/Real Book/Books/Real Book/Real Book.pdf']]);
    const s = plan.songs.find((x) => x.songId === 's1');
    assert.equal(s.kind, 'slice');
    assert.equal(s.path, 'Various/Real Book/Books/Real Book/Blackbird');
    assert.deepEqual(s.overrides, { artist: 'The Beatles', album: 'White Album' });
    assert.equal(plan.songs.find((x) => x.kind === 'book').path, 'Various/Real Book/Books/Real Book');
});

test('a song that mixes a book range with an ordinary tab is an ordinary song and the range tab is listed', () => {
    const container = song('c1', 'B', 'V', 'R', [tab('ct', 'pdf1', 'R.pdf', { fileType: 'pdf' })], { isAlbumTabContainer: true });
    const mixed = song('s1', 'S', 'A', 'B', [tab('t1', 'pdf1', 'R.pdf', { isAlbumRange: true, startPage: 1, endPage: 2 }), tab('t2', 'f2', 's.gp5')]);
    const plan = planLibraryMigration({ songs: [container, mixed], storedFiles: [file('pdf1', 'R.pdf'), file('f2', 's.gp5')] });
    assert.equal(plan.songs.find((x) => x.songId === 's1').kind, 'song');
    assert.deepEqual(dest(plan, 'f2'), ['A/B/S/s.gp5']);
    assert.deepEqual(plan.unmapped.map((u) => u.kind), ['book-range-in-mixed-song']);
});

test('a range tab whose book is gone is listed and not placed', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'S', 'A', 'B', [tab('t1', 'pdf9', 'R.pdf', { isAlbumRange: true })])],
        storedFiles: [file('pdf9', 'R.pdf')],
    });
    assert.deepEqual(plan.moves, []);
    assert.deepEqual(plan.unmapped.map((u) => u.kind), ['range-without-book']);
});

test('an album container tab that is not a PDF becomes a loose file at album level', () => {
    const plan = planLibraryMigration({
        songs: [song('c1', 'B', 'Custom Music', 'Folder', [tab('ct', 'f1', 'notes.txt', { fileType: 'txt' })], { isAlbumTabContainer: true })],
        storedFiles: [file('f1', 'notes.txt')],
    });
    assert.deepEqual(plan.moves.map((m) => [m.role, m.to]), [['album-file', 'Custom Music/Folder/notes.txt']]);
});

test('pathUsable refuses what the contract or the S3 key budget would; the deepest app-made path still fits', () => {
    assert.equal(pathUsable('A/B/C/file.gp'), true);
    assert.equal(pathUsable('A/B:C/file.gp'), false);
    assert.equal(pathUsable(`${'\u4e00'.repeat(80)}/${'\u4e8c'.repeat(80)}/${'x'.repeat(100)}/${'\u4e09'.repeat(80)}/${'\u56db'.repeat(80)}`), false, 'over 1000 bytes');
    // artist, album, Books, book and a file at the 240 byte name limit: the most a book PDF can take
    const deepest = ['\u4e00', '\u4e8c'].map((c) => c.repeat(80)).concat(['Books', '\u4e09'.repeat(80), '\u56db'.repeat(80)]).join('/');
    assert.equal(pathUsable(deepest), true);
});

test('setlist items and recents are rewritten to the song path and the tab file path; unknown songs are listed', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'S', 'A', 'B', [tab('t1', 'f1', 'x.gp5')])],
        storedFiles: [file('f1', 'x.gp5')],
        setlists: [{ id: 'l1', items: [{ id: 'i1', songId: 's1', tabId: 't1' }, { id: 'i2', songId: 's1', tabId: null }, { id: 'i3', songId: 'nope', tabId: null }] }],
        recents: [{ id: 's1_recent', librarySongId: 's1', tabId: 't1' }],
    });
    assert.deepEqual(plan.references, [
        { store: 'library_setlists', recordId: 'l1', itemId: 'i1', from: 's1', to: 'A/B/S', toFile: 'A/B/S/x.gp5' },
        { store: 'library_setlists', recordId: 'l1', itemId: 'i2', from: 's1', to: 'A/B/S', toFile: null },
        { store: 'library_recents', recordId: 's1_recent', from: 's1', to: 'A/B/S', toFile: 'A/B/S/x.gp5' },
    ]);
    assert.deepEqual(plan.unmapped.map((u) => [u.kind, u.itemId]), [['reference-to-unknown-song', 'i3']]);
});

test('every planned path passes the storage contract and the layout rules, and the plan is the same on a second run', () => {
    const state = {
        songs: [
            song('s1', 'Yesterday', 'The Beatles', 'Help!', [tab('t1', 'f1', 'Yesterday.gp5'), tab('t2', 'f2', 'Yesterday.pdf', { fileType: 'pdf' })]),
            song('s2', 'Café', 'Édith', '', [tab('t3', 'f3', 'cafe.txt', { fileType: 'txt' })]),
            song('s3', 'Where Is My Mind?', 'Pixies', 'Surfer Rosa', []),
        ],
        storedFiles: [file('f1', 'Yesterday.gp5'), file('f2', 'Yesterday.pdf'), file('f3', 'cafe.txt')],
    };
    const a = planLibraryMigration(state);
    assert.deepEqual(planLibraryMigration(state), a);
    for (const m of a.moves) { checkStorePath(m.to); for (const seg of m.to.split('/').slice(0, -1)) assert.deepEqual(layoutNameProblems(seg, { kind: 'folder' }), [], m.to); }
    assert.equal(a.songs.find((s) => s.songId === 's2').path, 'Édith/Unknown Album/Café');
});

test('the dry-run report counts and words what would happen, and lists what is left in place', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'Song', 'A', 'B', [tab('t1', 'f1', 'a.gp')]), song('s2', 'Song', 'A', 'B', [tab('t2', null, 'drive')])],
        storedFiles: [file('f1', 'a.gp'), file('x', 'stray.gp')],
        recents: [{ id: 'r', librarySongId: 's1', tabId: 't1' }],
    });
    const { counts, lines } = describeMigrationPlan(plan);
    assert.deepEqual(counts, { songs: 2, books: 0, slices: 0, filesToMove: 1, filesToCopy: 0, conflicts: 1, unmapped: 2, references: 1 });
    assert.ok(lines.some((l) => /1 stored files would be moved/.test(l)));
    assert.ok(lines.some((l) => /Nothing is merged/.test(l)));
    assert.ok(lines.some((l) => /1 left in place: stored-file-unreferenced/.test(l)));
    assert.deepEqual(describeMigrationPlan(planLibraryMigration({})).counts.songs, 0);
});

test('an empty or malformed snapshot plans nothing and does not throw', () => {
    for (const input of [undefined, {}, { songs: null, storedFiles: 'x' }, { songs: [null, {}, { id: null }] }]) {
        const plan = planLibraryMigration(input);
        assert.deepEqual([plan.moves, plan.songs], [[], []]);
    }
});

test('custom music has its own top-level folder with no Unknown Album level', () => {
    const plan = planLibraryMigration({
        songs: [
            song('s1', 'Autumn Leaves', 'Custom Music', '', [tab('t1', 'f1', 'Autumn Leaves.pdf')]),
            song('s2', 'Equinox', 'Custom Music', '', [tab('t2', 'f2', 'Equinox.pdf')], { isCustom: true, folderPath: 'Jazz' }),
        ],
        storedFiles: [file('f1', 'Autumn Leaves.pdf'), file('f2', 'Equinox.pdf')],
    });
    assert.deepEqual(dest(plan, 'f1'), ['Custom Music/Autumn Leaves/Autumn Leaves.pdf']);
    assert.deepEqual(dest(plan, 'f2'), ['Custom Music/Jazz/Equinox/Equinox.pdf']);
});

test('custom music root books (the stand-in container "Custom Music") go into Custom Music/Books, not a Custom Music/Custom Music folder; a folder\'s books stay in that folder', () => {
    const root = song('c1', 'Custom Music', 'Custom Music', 'Custom Music', [pdfTab('ct', 'pdf1', 'Jazz Real Book'), pdfTab('cb', 'pdf2', 'Chord Dictionary')], { isAlbumTabContainer: true, isCustom: true, folderPath: 'Custom Music' });
    const inFolder = song('c2', 'Jazz', 'Custom Music', 'Jazz', [pdfTab('cj', 'pdf3', 'Fake Book')], { isAlbumTabContainer: true, isCustom: true, folderPath: 'Jazz' });
    const slice = song('s1', 'Equinox', 'Custom Music', '', [pdfTab('t1', 'pdf1', 'Equinox (pp. 152-152)', { isAlbumRange: true, startPage: 152, endPage: 152 })], { isCustom: true });
    const plan = planLibraryMigration({ songs: [root, inFolder, slice], storedFiles: [file('pdf1', 'Jazz Real Book.pdf'), file('pdf2', 'Chord Dictionary.pdf'), file('pdf3', 'Fake Book.pdf')] });
    assert.deepEqual(dest(plan, 'pdf1'), ['Custom Music/Books/Jazz Real Book/Jazz Real Book.pdf']);
    assert.deepEqual(dest(plan, 'pdf2'), ['Custom Music/Books/Chord Dictionary/Chord Dictionary.pdf']);
    assert.deepEqual(dest(plan, 'pdf3'), ['Custom Music/Jazz/Books/Fake Book/Fake Book.pdf']);
    assert.equal(plan.songs.find((x) => x.songId === 's1').path, 'Custom Music/Books/Jazz Real Book/Equinox');
});

// --- a PDF shared by two or more songs exists only as a book ---
const pdfTab = (id, fid, name, extra = {}) => tab(id, fid, name, { fileType: 'pdf', ...extra });

test('two songs sharing a PDF: it becomes a book under the first-added song, both are slices with their own artist and album', () => {
    const input = deepFreeze({
        songs: [
            song('s2', 'Two', 'Artist B', 'Album B', [pdfTab('t2', 'p1', 'Chords.pdf', { startPage: 5, endPage: 8 })]),
            song('s1', 'One', 'Artist A', 'Album A', [pdfTab('t1', 'p1', 'Chords.pdf', { startPage: 1, endPage: 4 })]),
        ],
        storedFiles: [file('p1', 'Chords.pdf', 5e6)],
        setlists: [{ id: 'l1', items: [{ id: 'i1', songId: 's2', tabId: 't2' }] }],
    });
    const plan = planLibraryMigration(input);
    assert.deepEqual(plan.moves.map((m) => [m.op, m.role, m.songId, m.to]), [['move', 'book-pdf', 's1', 'Artist A/Album A/Books/Chords/Chords.pdf']]);
    const book = plan.songs.find((x) => x.kind === 'book');
    assert.equal(book.path, 'Artist A/Album A/Books/Chords');
    const s1 = plan.songs.find((x) => x.songId === 's1' && x.kind === 'slice');
    const s2 = plan.songs.find((x) => x.songId === 's2' && x.kind === 'slice');
    assert.equal(s1.path, 'Artist A/Album A/Books/Chords/One');
    assert.deepEqual(s1.overrides, { artist: 'Artist A', album: 'Album A' });
    assert.equal(s2.path, 'Artist A/Album A/Books/Chords/Two');
    assert.deepEqual(s2.overrides, { artist: 'Artist B', album: 'Album B' });
    assert.deepEqual(plan.unmapped, []);
    assert.equal(plan.references[0].to, s2.path);
    assert.equal(describeMigrationPlan(plan).counts.slices, 2);
    assert.equal(describeMigrationPlan(plan).counts.filesToCopy, 0);
});

test('three songs sharing a PDF make one book and three slices; a tab without page range is the whole range', () => {
    const plan = planLibraryMigration({
        songs: [1, 2, 3].map((n) => song(`s${n}`, `Song ${n}`, 'A', 'B', [pdfTab(`t${n}`, 'p1', 'x.pdf', n === 2 ? {} : { startPage: n, endPage: n + 1 })])),
        storedFiles: [file('p1', 'x.pdf')],
    });
    assert.equal(plan.moves.length, 1);
    assert.equal(plan.songs.filter((x) => x.kind === 'book').length, 1);
    assert.deepEqual(plan.songs.filter((x) => x.kind === 'slice').map((x) => x.path), ['A/B/Books/x/Song 1', 'A/B/Books/x/Song 2', 'A/B/Books/x/Song 3']);
});

test('a PDF used by one song only stays an ordinary score; a PDF already a container book is not made a second book', () => {
    const one = planLibraryMigration({ songs: [song('s1', 'S', 'A', 'B', [pdfTab('t1', 'p1', 'x.pdf')])], storedFiles: [file('p1', 'x.pdf')] });
    assert.deepEqual(one.moves.map((m) => [m.role, m.to]), [['score', 'A/B/S/x.pdf']]);
    const container = song('c1', 'Bk', 'V', 'R', [pdfTab('ct', 'p1', 'x.pdf')], { isAlbumTabContainer: true });
    const plan = planLibraryMigration({ songs: [container, song('s1', 'S', 'A', 'B', [pdfTab('t1', 'p1', 'x.pdf')]), song('s2', 'T', 'A', 'B', [pdfTab('t2', 'p1', 'x.pdf')])], storedFiles: [file('p1', 'x.pdf')] });
    assert.equal(plan.songs.filter((x) => x.kind === 'book').length, 1);
    assert.deepEqual(plan.moves.map((m) => [m.op, m.role]), [['move', 'book-pdf'], ['copy', 'score'], ['copy', 'score']], 'unchanged: whole-file tabs of a container PDF are copies');
    assert.equal(plan.songs.find((x) => x.songId === 's1').kind, 'song');
});

test('a shared non-PDF file keeps the copy behaviour', () => {
    const plan = planLibraryMigration({
        songs: [song('s1', 'One', 'A', 'B', [tab('t1', 'g1', 'x.gp5')]), song('s2', 'Two', 'A', 'B', [tab('t2', 'g1', 'x.gp5')])],
        storedFiles: [file('g1', 'x.gp5')],
    });
    assert.deepEqual(plan.moves.map((m) => [m.op, m.role]), [['move', 'score'], ['copy', 'score']]);
    assert.deepEqual(plan.songs.map((x) => x.kind), ['song', 'song']);
});

test('a song that mixes the shared PDF with another tab stays an ordinary song and the case is listed', () => {
    const plan = planLibraryMigration({
        songs: [
            song('s1', 'One', 'A', 'B', [pdfTab('t1', 'p1', 'x.pdf', { startPage: 1, endPage: 2 })]),
            song('s2', 'Two', 'A', 'B', [pdfTab('t2', 'p1', 'x.pdf', { startPage: 3, endPage: 4 }), tab('t3', 'g1', 'two.gp5')]),
            song('s3', 'Three', 'A', 'B', [pdfTab('t4', 'p1', 'x.pdf', { startPage: 5, endPage: 6 })]),
        ],
        storedFiles: [file('p1', 'x.pdf'), file('g1', 'two.gp5')],
    });
    assert.equal(plan.songs.find((x) => x.songId === 's2').kind, 'song');
    assert.equal(plan.songs.find((x) => x.songId === 's1' && x.kind !== 'book').kind, 'slice');
    assert.equal(plan.songs.find((x) => x.songId === 's3').kind, 'slice');
    assert.deepEqual(dest(plan, 'g1'), ['A/B/Two/two.gp5']);
    assert.deepEqual(plan.unmapped.map((u) => [u.kind, u.songId, u.tabId]), [['book-range-in-mixed-song', 's2', 't2']]);
    assert.equal(plan.moves.filter((m) => m.fromId === 'p1').length, 1);
});

test('two shared PDFs with the same name get separate book folders, and every path is valid', () => {
    const plan = planLibraryMigration({
        songs: [
            song('s1', 'One', 'A', 'B', [pdfTab('t1', 'p1', 'Book.pdf'), pdfTab('t1b', 'p2', 'Book.pdf')]),
            song('s2', 'Two', 'A', 'B', [pdfTab('t2', 'p1', 'Book.pdf')]),
            song('s3', 'Three', 'A', 'B', [pdfTab('t3', 'p2', 'Book.pdf')]),
        ],
        storedFiles: [file('p1', 'Book.pdf'), file('p2', 'Book.pdf')],
    });
    const pdfs = plan.moves.filter((m) => m.role === 'book-pdf').map((m) => m.to);
    assert.equal(new Set(pdfs).size, 2);
    for (const m of plan.moves) assert.doesNotThrow(() => checkStorePath(m.to));
});
