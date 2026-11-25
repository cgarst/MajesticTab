// Run with: node --test tests/folderLibraryList.test.mjs
// The folder library's songs in the library page (preview). Node cannot draw the page, so this checks the model and markup with real data from a fake IndexedDB library,
// the flag-off no-op, and the call site by source pattern (gated by the flag, after the old render, which is unchanged).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { listModel, listHtml, mountFolderLibraryList, LIST_LIMIT } from '../src/folderLibraryList.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

async function setup(flag = '1') {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    for (const p of ['Band/Album/Tune/Tune.gp5', 'Band/Album/Other/Other.gp5', 'Custom Music/Riff/Riff.gp5', 'Band/Album/stray.flac']) await s.write(p, u8(p));
    s.close();
    return createFolderLibrary({ storage: { getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY ? flag : null) }, ...fake });
}

test('model: songs, Custom Music and Unfiled files in groups, path as the subtitle, sorted by path', async () => {
    const lib = await setup();
    await lib.refresh();
    const groups = listModel(lib.listSongs(), lib.needsAttention().filter((n) => n.kind === 'unfiled'));
    const by = Object.fromEntries(groups.map((g) => [g.key, g]));
    assert.deepEqual(by.songs.rows.map((r) => r.path), ['Band/Album/Other', 'Band/Album/Tune']);
    assert.equal(by.songs.rows[1].subtitle, 'Band/Album/Tune');
    assert.deepEqual(by.custom.rows.map((r) => r.path), ['Custom Music/Riff']);
    assert.ok(by.unfiled.rows.some((r) => r.path === 'Band/Album/stray.flac' && r.kind === 'unfiled'));
    assert.equal(by.books, undefined, 'an empty group is left out');
});

test('model: search by title, artist, album and path; an empty result says so', async () => {
    const lib = await setup();
    await lib.refresh();
    const views = lib.listSongs();
    assert.deepEqual(listModel(views, [], 'TUNE').flatMap((g) => g.rows.map((r) => r.path)), ['Band/Album/Tune']);
    assert.equal(listModel(views, [], 'riff')[0].key, 'custom');
    assert.deepEqual(listModel(views, [], 'zzz'), []);
    assert.match(listHtml([], { query: 'zzz' }), /Nothing matches\./);
    assert.match(listHtml([]), /No songs found in the folder library\./);
});

test('model: a group draws at most LIST_LIMIT rows and says how many are left', () => {
    const views = Array.from({ length: LIST_LIMIT + 5 }, (_, i) => ({ path: `A/B/S${String(i).padStart(4, '0')}`, title: `S${i}`, kind: 'song' }));
    const g = listModel(views)[0];
    assert.equal(g.rows.length, LIST_LIMIT);
    assert.equal(g.total, LIST_LIMIT + 5);
    assert.match(listHtml([g]), /Showing the first 200 of 205 items\. Search to narrow the list\./);
});

test('markup: flat rows, sentence case, one action per song row, escaped, no pills, icons or filled buttons', async () => {
    const lib = await setup();
    await lib.refresh();
    const html = listHtml(listModel(lib.listSongs(), lib.needsAttention().filter((n) => n.kind === 'unfiled')));
    assert.doesNotMatch(html, /\b(badge|chip|pill|btn-primary|btn-theme-primary|bi-|card)\b|<svg|<img/i);
    assert.match(html, /data-fl="open" data-path="Band\/Album\/Tune"/);
    assert.match(html, />Manage files</);
    assert.match(html, /data-fl="attention">Review</);
    assert.match(html, /<h6 class="sf-heading" id="fl_custom">Custom Music/);
    const nasty = listHtml(listModel([{ path: 'A/B/<i>x</i>', title: '<i>x</i>', kind: 'song' }]));
    assert.doesNotMatch(nasty, /<i>x/);
    assert.doesNotMatch(src('folderLibraryList.js'), /http|[A-Z][a-z]+ [A-Z][a-z]+<\/(h6|span|button)>/);
});

test('flag off: mounting is a no-op and nothing is read', async () => {
    const lib = await setup('0');
    let touched = 0;
    const doc = { createElement() { touched++; return {}; } };
    const content = { querySelector() { touched++; }, prepend() { touched++; } };
    assert.equal(mountFolderLibraryList(content, { lib, open() {}, doc }), false);
    assert.equal(mountFolderLibraryList(content, { lib: null, doc }), false);
    assert.equal(touched, 0);
    assert.deepEqual([...lib.listSongs()], []);
});

test('call site: the library view draws as before and adds the block only with the flag on, by dynamic import; the module never writes', () => {
    const f = src('libraryModal.js');
    const render = f.indexOf("await renderLibraryBrowseView(content, { keepScroll, keepSongsScroll: keepScroll });");
    const hook = f.indexOf("if (getFolderLibrary()?.enabled) import('./folderLibraryList.js')", render);
    const next = f.indexOf("} else if (activeView === 'recents')", render);
    assert.ok(render > 0 && hook > render && hook < next, 'the hook follows the unchanged old render in the same branch');
    assert.match(f, /open: \(p\) => openLibraryTab\(p\)/);
    const m = src('folderLibraryList.js');
    assert.doesNotMatch(m, /housekeep|writeMapping|setSelected|localStorage|indexedDB|libraryStore|fileStore/);
    assert.match(m, /if \(!content \|\| !lib\?\.enabled/);
    assert.match(src('design.css'), /\.fl-open \{/);
});
