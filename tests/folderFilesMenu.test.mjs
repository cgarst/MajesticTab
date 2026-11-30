// Run with: node --test tests/folderFilesMenu.test.mjs
// A folder library song's or album's "…" menu: the download status (folderLibrary.folderFiles, folderFilesMenu.filesStatusText) and where Browse files points.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { filesStatusText, cloudStateHtml } from '../src/folderFilesMenu.js';
import { viewToSong } from '../src/folderLibrarySongs.js';

const enc = new TextEncoder();
const big = (c) => { const b = new Uint8Array(200000); b.fill(c.charCodeAt(0)); return b; };
const SONG = (extra = {}) => enc.encode(JSON.stringify({ format: 'majestictab_song', version: 1, tabs: {}, ...extra }));
const LOC = 'test|cloud';
const A = 'Band/Album/Alpha', B = 'Band/Album/Beta';
const noPack = async () => { throw new Error('no pack in this test'); };

async function setup({ withCloud = true } = {}) {
    const remote = createMemoryStore(); await remote.open({ create: true });
    for (const [p, b] of [[`${A}/song.json`, SONG()], [`${A}/Alpha.gp`, enc.encode('score a')], [`${A}/alpha.mp3`, big('a')],
        [`${B}/song.json`, SONG({ pinned: true })], [`${B}/Beta.gp`, enc.encode('score b')], [`${B}/beta.mp3`, big('b')]]) await remote.write(p, b, { ifVersion: null });
    const local = createMemoryStore(); await local.open({ create: true });
    const ls = new Map([[FOLDER_LIBRARY_FLAG_KEY, '1'], ['majestictab_sync_hybrid', '1']]);
    const lib = createFolderLibrary({
        storage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null) }, ...createFakeIndexedDb(), readPack: noPack,
        createStore: async () => local, hashFile: async (p) => `h:${p}`, openRemote: async () => ({ remote, location: LOC }),
    });
    await lib.refresh();
    if (withCloud) { await lib.syncTree(remote, { location: LOC, confirmed: true, history: null }); await lib.refresh(); }
    return { lib, local, remote };
}

test('folderFiles: a song kept in the cloud, a pinned (downloaded) song, and their album', async () => {
    const { lib } = await setup();
    assert.deepEqual(await lib.folderFiles(A), { here: 0, inCloud: 2, total: 2, cloud: true, first: `${A}/song.json` });
    assert.deepEqual(await lib.folderFiles(B), { here: 2, inCloud: 0, total: 2, cloud: true, first: `${B}/song.json` });
    const album = await lib.folderFiles('Band/Album');
    assert.deepEqual([album.here, album.inCloud, album.first], [2, 2, A], 'the album reveals one of its song folders');
});

test('folderFiles without a sync location: nothing is in the cloud and no status is shown', async () => {
    const { lib, local } = await setup({ withCloud: false });
    await local.write(`${A}/song.json`, SONG(), { ifVersion: null });
    await local.write(`${A}/a.gp`, enc.encode('x'), { ifVersion: null });
    await lib.refresh();
    const st = await lib.folderFiles(A);
    assert.equal(st.cloud, false);
    assert.equal(filesStatusText(st, 'Google Drive'), null);
});

test('the status line', () => {
    assert.equal(filesStatusText({ cloud: true, here: 3, inCloud: 0, total: 3 }, 'Google Drive'), 'Downloaded');
    assert.equal(filesStatusText({ cloud: true, here: 0, inCloud: 3, total: 3 }, 'Google Drive'), 'In Google Drive');
    assert.equal(filesStatusText({ cloud: true, here: 1, inCloud: 2, total: 3 }, 'Google Drive'), 'In Google Drive', 'partly here (a score opened, its recording not played) is still in the cloud: two states');
    assert.equal(filesStatusText({ cloud: true, here: 0, inCloud: 0, total: 0 }, 'Google Drive'), null, 'a song with no files says nothing');
    assert.equal(filesStatusText(null), null);
});

test('the row icon: filesStateNow from the last read of the tree, through the song record, to a grey cloud with a down arrow while the song is in the cloud, nothing once downloaded', async () => {
    const { lib } = await setup();
    assert.deepEqual(lib.filesStateNow(A), { here: 0, inCloud: 2, total: 2 });
    assert.deepEqual(lib.filesStateNow(B), { here: 2, inCloud: 0, total: 2 });
    assert.equal(lib.filesStateNow('No/Such/Song'), null);
    assert.deepEqual(viewToSong(lib.getSong(A), [], lib.filesStateNow(A)).filesState, { here: 0, inCloud: 2, total: 2 });
    assert.match(cloudStateHtml(lib.filesStateNow(A), 'Google Drive'), /class="song-cloud-state"[^>]*aria-label="In Google Drive"><i class="bi-cloud-arrow-down"/);
    assert.equal(cloudStateHtml(lib.filesStateNow(B), 'Google Drive'), '', 'downloaded: no icon');
    assert.match(cloudStateHtml({ here: 1, inCloud: 1, total: 2 }, 'Google Drive'), /aria-label="In Google Drive"><i class="bi-cloud-arrow-down"/);
    assert.equal(cloudStateHtml(null), '');
    const { lib: local } = await setup({ withCloud: false });
    assert.equal(local.filesStateNow(A), null, 'no sync: no icon');
});

test('opening a song downloads all of it: every cloud-only file of the folder comes down, one notice for the song; the row then says Downloaded', async () => {
    const { lib, local } = await setup();
    assert.deepEqual(lib.filesStateNow(A), { here: 0, inCloud: 2, total: 2 });
    const seen = [];
    const saved = { dispatchEvent: globalThis.dispatchEvent, CustomEvent: globalThis.CustomEvent };
    globalThis.CustomEvent = class { constructor(type, o) { this.type = type; this.detail = o?.detail; } };
    globalThis.dispatchEvent = (e) => { seen.push([e.type, e.detail.phase]); return true; };
    let out;
    try { out = await lib.downloadSong(A); } finally { globalThis.dispatchEvent = saved.dispatchEvent; globalThis.CustomEvent = saved.CustomEvent; }
    assert.deepEqual(out, { files: 2, failed: 0 });
    assert.ok((await local.stat(`${A}/alpha.mp3`)) && (await local.stat(`${A}/Alpha.gp`)));
    assert.deepEqual(lib.filesStateNow(A), { here: 2, inCloud: 0, total: 2 });
    assert.deepEqual(seen.map((x) => x.join(':')), ['folderLibrary:songFetch:start', 'folderLibrary:songFetch:progress', 'folderLibrary:songFetch:progress', 'folderLibrary:songFetch:done'], 'no per-file notices');
    assert.deepEqual(await lib.downloadSong(A), { files: 0, failed: 0 }, 'a second open has nothing to do');
});

test('a downloaded song stays whole: a file another device adds to it comes down at the next sync; a song not downloaded keeps it in the cloud', async () => {
    const { lib, local, remote } = await setup();
    await lib.downloadSong(A);
    await remote.write(`${A}/backing.mp3`, big('k'), { ifVersion: null });
    const C = 'Band/Album/Gamma';
    await remote.write(`${C}/song.json`, SONG(), { ifVersion: null });
    await remote.write(`${C}/gamma.mp3`, big('g'), { ifVersion: null });
    await lib.syncTree(remote, { location: LOC, confirmed: true, history: null });
    await lib.refresh();
    assert.ok(await local.stat(`${A}/backing.mp3`), 'the downloaded song gets its new file');
    assert.deepEqual(lib.filesStateNow(A), { here: 3, inCloud: 0, total: 3 });
    assert.equal(await local.stat(`${C}/gamma.mp3`), null, 'a song never opened stays in the cloud');
    assert.deepEqual(lib.filesStateNow(C), { here: 0, inCloud: 1, total: 1 });
});
