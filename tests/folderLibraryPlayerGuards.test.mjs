// Run with: node --test tests/folderLibraryPlayerGuards.test.mjs
// Wiring step 3, flag off: the call sites the node tests cannot import (soundPlayer, the audio panel, the controller) are checked by source pattern;
// the store guards are also run with a plain key to show the old branch answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadRecord, saveRecord, listRecords, deleteRecord } from '../src/audioSync/syncStore.js';

const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const memory = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } }; };
const media = { kind: 'youtube', videoId: 'abc123abc12' };
const pts = [{ barIndex: 0, occurrence: 0, pos: 0, timeMs: 0 }, { barIndex: 1, occurrence: 0, pos: 0, timeMs: 900 }];

test('syncStore with an ordinary song key: the old per-key storage answers (flag off proof)', () => {
    const st = memory();
    assert.equal(loadRecord('Band - Tune', media, st), null);
    assert.ok(saveRecord('Band - Tune', media, pts, st));
    assert.equal(st.length, 1);
    assert.equal(loadRecord('Band - Tune', media, st).points.length, 2);
    assert.equal(listRecords('Band - Tune', st).length, 1);
    deleteRecord('Band - Tune', media, st);
    assert.equal(st.length, 0);
});

test('every guard names the folder library first and the old code follows', () => {
    const ss = src('audioSync/syncStore.js');
    for (const fn of ['loadRecord', 'loadRestorePoint', 'listRecords', 'listOwnRecords', 'listPdfRecordsForMedia']) assert.match(ss, new RegExp(`export function ${fn}\\([^\\n]*\\) \\{\\n\\s*if \\(pathCtxOf\\(songKey\\)\\)`), fn);
    assert.match(ss, /export function saveRecord[\s\S]*?\{\n\s*if \(pathCtxOf\(songKey\)\) return savePathRecord/);
    assert.match(ss, /export function deleteRecord\([^\n]*\) \{\n\s*if \(pathCtxOf\(songKey\)\)/);
    assert.match(src('soundPlayer.js'), /export function getSongKey\(\) \{\n\s*const pathKey = pathPlayerKey\(playerState\);[^\n]*\n\s*if \(pathKey\) return pathKey;/);
    const as = src('audioSync/audioFileStore.js');
    for (const fn of ['saveAudioFile', 'listAudioFilesForSong', 'getAudioMeta', 'getAudioFile', 'linkAudioFile', 'relinkAudioFile', 'unlinkAudioFile', 'setAudioPeaks']) assert.match(as, new RegExp(`export async function ${fn}\\([^\\n]*\\) \\{\\n\\s*if \\((isPath|\\()`), fn);
    assert.match(src('audioSync/libraryAudio.js'), /export function adoptUnassignedAudio[^\n]*\n[^\n]*\n\s*if \(isPathKey\(songKey\)\) return false;/);
    assert.match(src('soundPlayer.js'), /export function rememberSongKey[\s\S]*?if \(pathLibrary\(librarySongId\)\) return;/);
});

test('the slot choices and song-keyed entries go through keyStorage, never straight to localStorage', () => {
    const sp = src('soundPlayer.js');
    assert.doesNotMatch(sp, /localStorage\.(get|set|remove)Item\((getStorageKey|removedKey|pickMarkerKey|slotSourceKey)\(/);
    for (const f of ['audioSync/audioFilePlayer.js', 'audioSync/realAudioController.js']) {
        const lines = src(f).split('\n').filter((l) => /localStorage\./.test(l) && !/mt_decoded_audio/.test(l) && !/^\s*(\/\/|\*)/.test(l));
        assert.deepEqual(lines, [], f);
        assert.match(src(f), /import \{ keyStorage \} from '\.\.\/folderLibraryPlayer\.js'/);
    }
    for (const f of ['audioSync/stemSet.js', 'audioSync/recordingMeta.js', 'audioSync/videoHistory.js']) assert.doesNotMatch(src(f), /storage = localStorage/, f);
});

test('the step-3 files that reach the store need no edit: they only call loadRecord, saveRecord, listRecords and the audio store', () => {
    for (const f of ['audioSync/syncSheet.js', 'audioSync/syncMode.js', 'audioSync/anchors.js', 'audioSync/borrowSync.js', 'audioSync/scoreRecordingStrip.js', 'audioSync/audioSyncUi.js', 'audioSync/audioSyncEditor.js', 'audioSync/looseFollow.js', 'textSync/textSync.js']) {
        const s = src(f);
        assert.doesNotMatch(s, /localStorage\.(get|set|remove)Item\([^)]*[Ss]ongKey/, f);
        assert.match(s, /syncStore\.js/, f);
    }
});

test('step 4: slotRecordings, jamYouTubeSync and addStems need no storage edit of their own', () => {
    for (const f of ['audioSync/slotRecordings.js', 'jam/jamYouTubeSync.js', 'audioSync/addStems.js']) {
        const lines = src(f).split('\n').filter((l) => /\blocalStorage\b/.test(l) && !/^\s*(\/\/|\*)/.test(l));
        assert.deepEqual(lines, [], f);   // every song-keyed read and write goes through syncStore, the audio store, recordingMeta or the slot controller
    }
    assert.match(src('jam/jamYouTubeSync.js'), /loadRecord\(getSongKey\(\)/);
    assert.match(src('audioSync/addStems.js'), /saveAudioFile\(/);   // a path song's file is added there, as a file in the song folder and a recordings entry
});
