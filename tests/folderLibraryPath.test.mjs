// Run with: node --test tests/folderLibraryPath.test.mjs
// Wiring step 1: identity by path, read only, behind the folder-library flag. Fake IndexedDB; nothing runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson } from '../src/storage/songJson.js';
import { saveBookJson, newBookJson } from '../src/storage/bookJson.js';
import { sha256 } from '../src/mpak/core/index.js';
import { isLibraryPath, pathLibrary, resolveByPath, fileForPath, tagsFromView } from '../src/folderLibraryPath.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack'); };
const P = (...ms) => ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0, source: 'manual' }));
const mapping = (points, extra = {}) => JSON.stringify({ version: 1, recording: 'yt-abc123abc12', anchorType: 'bar', points, ...extra });
const ytRec = { id: 'yt-abc123abc12', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] };
const T = 'Band/Album/Tune', L = 'Band/Album/Loose Tune', B = 'Band/Album/Books/Fake Book';

async function library(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const sha = await sha256(u8('lead score'));
    await s.write(`${T}/Lead/Lead.gp5`, u8('lead score'));
    await s.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 1000), { scoreSha256: sha })));
    await s.write(`${T}/Bass/Bass.gp5`, u8('bass score'));
    await saveSongJson(s, T, { base: null, next: { ...newSongJson(), recordings: [ytRec], selected: { original: 'yt-abc123abc12' } } });
    await s.write(`${L}/Loose Tune.gp5`, u8('loose score'));
    const pdf = u8('%PDF book'); const psha = await sha256(pdf);
    await s.write(`${B}/fake.pdf`, pdf);
    await saveBookJson(s, B, { base: null, next: { ...newBookJson(), pdfs: { [psha]: { label: 'Vol 1', pages: 100 } } } });
    await saveSongJson(s, `${B}/Slice`, { base: null, next: { ...newSongJson(), song: { artist: 'Band', album: 'Album' }, tabs: { [psha]: { book: psha, startPage: 2, endPage: 4 } } } });
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake, readPack: noPack });
    await lib.refresh();
    return { lib, sha };
}

test('isLibraryPath: paths yes; today\'s ids, urls and absolute paths no', () => {
    for (const id of ['Band/Album/Tune', 'a/b']) assert.equal(isLibraryPath(id), true);
    for (const id of ['song_1_2', 'tab_17_ab', 'pack_x', 'google-drive_abc', 'https://x/y', 'blob:abc/def', '/abs/path', '', null, undefined, 5]) assert.equal(isLibraryPath(id), false, String(id));
});

test('resolveByPath: default tab, a tab by sha256 and by folder name, a loose tab, selected and recordings', async () => {
    const { lib, sha } = await library();
    const r = resolveByPath(T, null, lib);
    assert.equal(r.view.path, T);
    assert.equal(r.score.sha256, r.view.defaultTab);
    assert.deepEqual(r.recordings.map((x) => x.id), ['yt-abc123abc12']);
    assert.deepEqual(r.selected, { original: 'yt-abc123abc12' });
    const lead = resolveByPath(T, sha, lib);
    assert.deepEqual(lead.scoreBytesRef, { kind: 'tab-folder', path: `${T}/Lead/Lead.gp5`, format: 'gp5' });
    assert.equal(resolveByPath(T, 'Bass', lib).scoreBytesRef.path, `${T}/Bass/Bass.gp5`);
    assert.equal(resolveByPath(T, 'Bass.gp5', lib).score.folder, 'Bass');
    assert.deepEqual(resolveByPath(L, null, lib).scoreBytesRef, { kind: 'loose', path: `${L}/Loose Tune.gp5`, format: 'gp5' });
    assert.equal(resolveByPath(T, 'nope', lib).scoreBytesRef, null);
    assert.equal(resolveByPath('Band/none', null, lib), null);
});

test('a book slice resolves to the book PDF and its page range', async () => {
    const { lib } = await library();
    const r = resolveByPath(`${B}/Slice`, null, lib);
    assert.deepEqual(r.scoreBytesRef, { kind: 'book', path: `${B}/fake.pdf`, format: 'pdf', startPage: 2, endPage: 4 });
});

test('syncFor: a tab folder mapping is its own; the other tab borrows only a bar sync of the default tab; mappingStale is passed on', async () => {
    const { lib, sha } = await library();
    const r = resolveByPath(T, sha, lib);
    const own = r.syncFor(r.view, 'yt-abc123abc12', sha);
    assert.equal(own.points, 2);
    assert.equal(own.mappingStale, false);
    const bass = r.view.scores.find((s) => s.folder === 'Bass').sha256;
    const b = r.syncFor(r.view, 'yt-abc123abc12', bass);
    if (r.view.defaultTab === sha) assert.equal(b.borrowedFrom, sha);
    assert.equal(r.syncFor(r.view, 'unknown', sha), null);
});

test('syncFor: a mapping that records another score is used and flagged mappingStale', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake); await s.open({ create: true });
    await s.write(`${T}/Lead/Lead.gp5`, u8('lead score'));
    await s.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 1000), { scoreSha256: 'a'.repeat(64) })));
    await saveSongJson(s, T, { base: null, next: { ...newSongJson(), recordings: [ytRec] } });
    s.close();
    const lib = createFolderLibrary({ storage: flag(true), ...fake, readPack: noPack });
    await lib.refresh();
    const r = resolveByPath(T, null, lib);
    const e = r.syncFor(r.view, 'yt-abc123abc12', r.score.sha256);
    assert.equal(e.mappingStale, true);
    assert.equal(e.points, 2);
});

test('fileForPath reads the score bytes and carries the song identity; a missing tab gives null; nothing is written', async () => {
    const { lib, sha } = await library();
    const f = await fileForPath(T, sha, lib);
    assert.equal(f.name, 'Lead.gp5');
    assert.equal(new TextDecoder().decode(new Uint8Array(await f.arrayBuffer())), 'lead score');
    assert.deepEqual([f.librarySongId, f.tabId, f.songTitle, f.artist], [T, sha, 'Tune', 'Band']);
    const sl = await fileForPath(`${B}/Slice`, null, lib);
    assert.deepEqual([sl.name, sl.startPage, sl.endPage], ['fake.pdf', 2, 4]);
    assert.equal(await fileForPath(T, 'nope', lib), null);
});

test('tagsFromView reads the four flags from the merged view', async () => {
    const { lib } = await library();
    assert.deepEqual(tagsFromView(lib.getSong(T)), { hasAudioFile: false, hasYouTube: true, hasStems: false, mapped: true });
});

test('flag off: pathLibrary, resolveByPath and fileForPath all answer null, so every old branch is taken', () => noLibrary(async () => {
    const { lib } = await library(false);
    assert.equal(lib.enabled, false);
    assert.equal(pathLibrary(T, lib), null);
    assert.equal(resolveByPath(T, null, lib), null);
    assert.equal(await fileForPath(T, null, lib), null);
    assert.equal(await lib.readFile(`${T}/Lead/Lead.gp5`), null);
    assert.equal(pathLibrary(T, null), null, 'no library installed at all');
    assert.equal(pathLibrary('song_1', { enabled: true }), null, 'flag on, id not a path: old branch');
}));

test('flag off, wiring: every call site is guarded by pathLibrary(...) and keeps the old code after it', () => {
    const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    const lm = src('libraryModal.js');
    assert.match(lm, /export async function openLibraryTab\(songId, tabId = null, setlistContext = \{\}\) \{\n    if \(pathLibrary\(songId\)\) return openLibraryPath\([^\n]*\n    const song = await getSongById\(songId\);/);
    assert.match(lm, /export async function openRecentItem\(r\) \{\n[^\n]*\n        if \(pathLibrary\(r\.librarySongId\) && await openLibraryPath\([^\n]*\) return;\n/);
    assert.match(src('setlistPlayer.js'), /async function openItem\(setlist, item\) \{\n[^\n]*\n    if \(pathLibrary\(item\.songId\)\) return openLibraryTab\([^\n]*\n    const song = await getSongById\(item\.songId\);/);
    assert.match(src('songLibraryTags.js'), /export function mediaTags\(song\) \{\n[^\n]*\n    if \(pathLib\?\.getSong\(song\.id\)\) return tagsFromView\([^\n]*\n    const local = localMediaTags\(song\);/);
    // saveToLibrary and navigationUtils open no library song, so they need no branch; a path-opened file carries librarySongId and is not savable
    assert.match(src('saveToLibrary.js'), /!file\.librarySongId/);
    assert.equal(src('folderLibraryPath.js').includes('http'), false, 'no url in a src comment');
});

test('an id with a slash is a path unless it is escaped with a scheme such as id:', () => {
    assert.equal(isLibraryPath('Band/Album/Song'), true);
    assert.equal(isLibraryPath('id:Band/Album/Song'), false);
    assert.equal(isLibraryPath('/abs/path'), false);
});
