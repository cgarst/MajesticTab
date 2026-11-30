// Run with: node --test tests/folderFilesMenu.test.mjs
// A folder library song's or album's "…" menu: the download status (folderLibrary.folderFiles, folderFilesMenu.filesStatusText) and where Browse files points.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { filesStatusText } from '../src/folderFilesMenu.js';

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
    return { lib, local };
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
    assert.equal(filesStatusText({ cloud: true, here: 0, inCloud: 3, total: 3 }, 'Google Drive'), 'In Google Drive only, not downloaded');
    assert.equal(filesStatusText({ cloud: true, here: 1, inCloud: 2, total: 3 }, 'Google Drive'), 'Partly downloaded: 1 of 3 files');
    assert.equal(filesStatusText({ cloud: true, here: 0, inCloud: 0, total: 0 }, 'Google Drive'), null, 'a song with no files says nothing');
    assert.equal(filesStatusText(null), null);
});
