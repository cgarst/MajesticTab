// Run with: node --test tests/folderLibraryBase.test.mjs
// Wiring step 3b: a path song's writes take their ifVersion base from a stat when the song opens, not at the first write.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson, readSongJson } from '../src/storage/songJson.js';
import { sha256 } from '../src/mpak/core/index.js';
import { fileForPath } from '../src/folderLibraryPath.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const P = (...ms) => ms.map((timeMs, bar) => ({ timeMs, bar, occurrence: 0, pos: 0, source: 'manual' }));
const T = 'Band/Album/Tune';
const yt = { id: 'yt-abc123abc12', role: 'original', sources: [{ type: 'youtube', videoId: 'abc123abc12' }] };
const mapping = (points) => JSON.stringify({ version: 1, recording: 'yt-abc123abc12', anchorType: 'bar', points });

async function setup() {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const sha = await sha256(u8('lead score'));
    await s.write(`${T}/Lead/Lead.gp5`, u8('lead score'));
    await s.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 1000))));
    await saveSongJson(s, T, { base: null, next: { ...newSongJson(), recordings: [yt] } });
    s.close();
    const lib = createFolderLibrary({ storage: { getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY ? '1' : null) }, ...fake });
    await lib.refresh();
    const other = async () => { const t = createIndexedDbStore(fake); await t.open({}); return t; };   // another writer on the same store
    return { lib, sha, other };
}
const req = (sha, ms) => ({ scoreSha: sha, recordingId: 'yt-abc123abc12', anchorType: 'bar', points: P(...ms) });

test('a mapping file changed by another writer after the song opened is a conflict and is not overwritten', async () => {
    const { lib, sha, other } = await setup();
    await lib.noteOpened(T);
    const t = await other();
    await t.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 5555))));
    const out = await lib.writeMapping(T, req(sha, [0, 2000]));
    assert.deepEqual(out, { ok: false, reason: 'conflict' });
    assert.match(new TextDecoder().decode(await t.read(`${T}/Lead/sync/yt-abc123abc12.json`)), /5555/);
});

test('without noteOpened the base is taken at the first write, so the same change goes through (the old behaviour)', async () => {
    const { lib, sha, other } = await setup();
    const t = await other();
    await t.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 5555))));
    assert.equal((await lib.writeMapping(T, req(sha, [0, 2000]))).ok, true);
});

test('a mapping file that did not exist at open and was created since is a conflict', async () => {
    const { lib, sha, other } = await setup();
    await lib.noteOpened(T);
    const t = await other();
    const file = `${T}/Lead/sync/yt-zzzzzzzzzzz.json`;
    await t.write(file, u8(JSON.stringify({ version: 1, recording: 'yt-zzzzzzzzzzz', anchorType: 'bar', points: P(0, 7) })));
    const newRecording = { id: 'yt-zzzzzzzzzzz', role: 'original', sources: [{ type: 'youtube', videoId: 'zzzzzzzzzzz' }] };
    const out = await lib.writeMapping(T, { scoreSha: sha, recordingId: 'yt-zzzzzzzzzzz', anchorType: 'bar', points: P(0, 9), newRecording });
    assert.deepEqual(out, { ok: false, reason: 'conflict' });
    assert.match(new TextDecoder().decode(await t.read(file)), /"timeMs":7/);
});

test('an own write moves the base on, so the next write of the same song is not a conflict', async () => {
    const { lib, sha } = await setup();
    await lib.noteOpened(T);
    assert.equal((await lib.writeMapping(T, req(sha, [0, 2000]))).ok, true);
    assert.equal((await lib.writeMapping(T, req(sha, [0, 3000]))).ok, true);
});

test('song.json changed after the song opened is merged, not replaced', async () => {
    const { lib, other } = await setup();
    await lib.noteOpened(T);
    const t = await other();
    const stored = await readSongJson(t, T);
    await saveSongJson(t, T, { base: stored.doc, baseVersion: stored.version, next: { ...stored.doc, recordings: [...stored.doc.recordings, { id: 'file9', role: 'backing', sources: [{ type: 'file', path: 'x.mp3' }] }] } });
    const out = await lib.setSelected(T, { role: 'original', recordingId: 'yt-abc123abc12' });
    assert.equal(out.ok, true);
    const after = await readSongJson(t, T);
    assert.ok(after.doc.recordings.some((r) => r.id === 'file9'), "the other writer's recording is kept");
    assert.equal(after.doc.selected.original, 'yt-abc123abc12');
});

test('fileForPath takes the base when the song opens', async () => {
    const { lib } = await setup();
    let noted = null;
    const spyLib = new Proxy(lib, { get: (o, k) => (k === 'noteOpened' ? async (p) => { noted = p; return o.noteOpened(p); } : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) });
    globalThis.majesticFolderLibrary = spyLib;
    const file = await fileForPath(T, null, spyLib);
    assert.ok(file);
    assert.equal(noted, T);
});

// ---- the failed-write message (wiring step 3b) ----
import { pathPlayerKey, commitMapping, pathWritesDone, setWriteFailureNotifier, MAPPING_NOT_SAVED, forgetPathContexts } from '../src/folderLibraryPlayer.js';

test('a failed mapping write shows "The mapping was not saved"; a good one shows nothing', async () => {
    forgetPathContexts();
    const { lib, sha, other } = await setup();
    globalThis.majesticFolderLibrary = lib;
    const shown = [];
    const old = setWriteFailureNotifier((m) => shown.push(m));
    const warn = console.warn; console.warn = () => {};
    try {
        await lib.noteOpened(T);
        const key = pathPlayerKey({ librarySongId: T, tabId: sha, artist: 'Band', title: 'Tune' }, lib);
        const media = { kind: 'youtube', videoId: 'abc123abc12' };
        const stored = (ms) => ({ anchorType: 'bar', points: P(...ms), updatedAt: 1 });
        assert.equal(commitMapping(key, media, stored([0, 2000])), true);
        await pathWritesDone(key);
        assert.deepEqual(shown, []);
        const t = await other();
        await t.write(`${T}/Lead/sync/yt-abc123abc12.json`, u8(mapping(P(0, 4444))));
        assert.equal(commitMapping(key, media, stored([0, 3000])), true);
        await pathWritesDone(key);
        assert.deepEqual(shown, [MAPPING_NOT_SAVED]);
        assert.equal(MAPPING_NOT_SAVED, 'The mapping was not saved');
    } finally { setWriteFailureNotifier(old); console.warn = warn; forgetPathContexts(); delete globalThis.majesticFolderLibrary; }
});
