// Run with: node --test tests/folderLibraryHousekeepingGuards.test.mjs
// Wiring step 5, the old per-key helpers: staleSyncKeys, libraryAudio, bulk import audio and the Classical tab video link do nothing for a path song (flag on) and are
// exactly as before for any other id (flag off, or an old record id). Functional where node can run the file, source pattern where it cannot (bulk import, Classical tab).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { staleSyncOfSong, dropSyncOfRemovedTabs } from '../src/audioSync/staleSyncKeys.js';
import { attachLibraryAudio, attachLibraryAudioAlternate, readLibraryAudio, adoptSongAudio, purgeSongAudio } from '../src/audioSync/libraryAudio.js';

const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const mem = () => { const m = new Map(); return { get length() { return m.size; }, key: (i) => [...m.keys()][i] ?? null, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
const PATH = { id: 'Band/Album/Tune', title: 'Tune', artist: 'Band', tabOptions: [{ name: 'Kept' }] };
const OLD = { id: 'song_123', title: 'Tune', artist: 'Band', tabOptions: [] };
const on = () => { globalThis.majesticFolderLibrary = { enabled: true }; };
const off = () => { delete globalThis.majesticFolderLibrary; };

test('flag on: a path song has no stale mappings to find or drop, and gets no per-key attachment, merge or purge', async () => {
    globalThis.localStorage = mem();
    on();
    try {
        localStorage.setItem(`yt_song_keys_${PATH.id}`, JSON.stringify([{ key: 'Gone tab', tabName: 'Gone' }]));
        assert.deepEqual(staleSyncOfSong(PATH), []);
        assert.equal(dropSyncOfRemovedTabs(PATH, [{ name: 'Gone' }]), 0);
        attachLibraryAudio(PATH, 'a1', 'original');
        attachLibraryAudioAlternate(PATH, 'a2', 'backing');
        assert.deepEqual(readLibraryAudio(PATH.id), []);
        const before = localStorage.m.size;
        adoptSongAudio(OLD, PATH);
        adoptSongAudio(PATH, OLD);
        await purgeSongAudio(PATH);
        assert.equal(localStorage.m.size, before, 'no entry was added or removed');
        assert.ok(localStorage.getItem(`yt_song_keys_${PATH.id}`), 'purge did not touch the song');
    } finally { off(); }
});

test('flag off, or an old record id: the same calls behave as before', async () => {
    globalThis.localStorage = mem();
    attachLibraryAudio(OLD, 'a1', 'original');
    assert.deepEqual(readLibraryAudio(OLD.id), [{ audioId: 'a1', slot: 'original' }]);
    on();
    try {
        attachLibraryAudioAlternate(OLD, 'a2', 'backing');   // flag on, but the id is not a path
        assert.equal(readLibraryAudio(OLD.id).length, 2);
    } finally { off(); }
    attachLibraryAudio(PATH, 'a3', 'original');   // flag off: a path-looking id is a plain id again
    assert.equal(readLibraryAudio(PATH.id).length, 1);
});

test('each guard is the first line of its function and the old code follows (source pattern)', () => {
    const lib = src('audioSync/libraryAudio.js');
    for (const head of ['export function attachLibraryAudioAlternate(song, audioId, slot) {', 'export function attachLibraryAudio(song, audioId, slot) {', 'export function adoptSongAudio(from, to) {', 'export async function adoptLibraryAudio(songId, songKey) {', 'export async function purgeSongAudio(song) {']) {
        const i = lib.indexOf(head);
        assert.ok(i > 0, head);
        assert.match(lib.slice(i + head.length, i + head.length + 70), /^\n    if \(pathLibrary\(/, head);
    }
    const stale = src('audioSync/staleSyncKeys.js');
    assert.match(stale, /export function staleSyncOfSong\(song, \{ removed = null \} = \{\}\) \{\n    if \(pathLibrary\(song\?\.id\)\) return \[\];/);
    assert.match(stale, /export function dropSyncOfRemovedTabs\(song, removed\) \{\n    if \(pathLibrary\(song\?\.id\)\) return 0;/);
    const bulk = src('bulkImport/audioImport.js');
    assert.match(bulk, /try \{\n\s+if \(pathLibrary\(row\.pick\.songId\)\) \{ row\.note = [^\n]+throw new Error\(row\.note\); \}[^\n]*\n\s+const song = await getSongById\(row\.pick\.songId\);/);
    const ct = src('classtab/classtabTool.js');
    assert.match(ct, /if \(!songKey \|\| !url\) return;\n    if \(isPathKey\(songKey\)\) return;/);
    // bulk import with the flag on: songs and matching come from the folder library, and each row goes through the song folder or book writer, never the old records
    const bi = src('bulkImport/bulkImportTool.js');
    assert.match(bi, /if \(lib\) \{   \/\/ folder library \(flag on\)[^\n]*\n\s+const r = await importToFolder\(lib, row, file\);/);
    assert.match(bi, /return \(await folderLibrarySongs\(\)\.catch\(\(\) => null\)\) \?\? await getAllSongs\(\);/);
    const tf = bi.slice(bi.indexOf('async function importToFolder'), bi.indexOf('/** A tab book goes on the album'));
    assert.doesNotMatch(tf, /saveSongToLibrary|mapOpenFileToSong|saveMpakToLibrary|addTabOptionToAlbum|saveStoredFile/);
});
