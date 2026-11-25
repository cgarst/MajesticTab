// Run with: node --test tests/folderLibraryRecents.test.mjs
// Wiring step 3, slice 0, then reversed (library writes 1): a song opened by path adds no entry to the OLD recents store and changes no old library record; with the flag on it is recorded in `_library/recents` instead (tests/folderLibraryRecentsWrite.test.mjs). Source-pattern tests for the
// call sites (main.js and the readers are not importable in node), plus a behaviour test of the state helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setActiveLibraryId, activePathSong } from '../src/folderLibraryPath.js';

const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const lib = { enabled: true };

test('the active path song is known only with the flag on and a path id', () => {
    setActiveLibraryId('Band/Album/Tune');
    assert.equal(activePathSong(lib), true);
    assert.equal(activePathSong({ enabled: false }), false);
    assert.equal(activePathSong(null), false);
    setActiveLibraryId('song_123');
    assert.equal(activePathSong(lib), false);
    setActiveLibraryId(null);
    assert.equal(activePathSong(lib), false);
});

test('recents and old-record writers start with a path guard, the old code follows', () => {
    const ls = src('libraryStore.js');
    assert.match(ls, /export async function addRecentOpened[\s\S]*?pathLibrary\(fileInfo\.librarySongId\)\) \{ await recordPathOpen\(fileInfo\); return null; \}/);
    assert.match(ls, /export async function updateRecentPosition[^\n]*\n\s*if \(saveFolderResume\(\{ lastBar, totalBars, positionUnit, scrollRatio \}\)\) return;/);
    assert.match(ls, /export async function updateLibrarySongFromScore[^\n]*\n\s*if \(activePathSong\(\)\) return false;/);
    assert.match(src('main.js'), /export function recordFileToRecents\(file\) \{\n\s*if \(pathLibrary\(file\.librarySongId\)\) \{ recordPathOpen\(file\); return; \}/);
    assert.match(src('soundPlayer.js'), /setActiveLibraryId\(librarySongId\)/);
});
