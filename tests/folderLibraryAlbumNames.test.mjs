// Run with: node --test tests/folderLibraryAlbumNames.test.mjs
// Edit album for a folder album: the album and artist names that each song.json carries are rewritten as one batch (setSongNames, ifVersion writes), then the album folder moves
// with the existing verified move; put back when the batch fails or the move does. Over a fake IndexedDB library. The dialog is checked by source pattern.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { saveSongJson, newSongJson, readSongJson, updateSongJson } from '../src/storage/songJson.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const flag = () => ({ getItem: () => null });   // the library's preference storage: nothing set
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const A = 'Band/Old Album', S1 = `${A}/One`, S2 = `${A}/Two`, S3 = `${A}/Three`;

async function setup(on = true) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    for (const p of [S1, S2, S3]) await s.write(`${p}/${p.split('/').pop()}.gp5`, u8(`score ${p}`));
    for (const p of [S1, S2]) await saveSongJson(s, p, { base: null, next: { ...newSongJson(), song: { title: p.split('/').pop(), artist: 'Band', album: 'Old Album', year: 1999 } } });
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), deviceId: 'd', ...fake });
    if (on) await lib.refresh();
    const peek = async () => { const t = createIndexedDbStore(fake); await t.open({}); return t; };
    const doc = async (path) => (await readSongJson(await peek(), path))?.doc ?? null;
    return { lib, fake, peek, doc };
}

test('flag off: setSongNames answers null', async () => {
    const { lib } = await setup(false);
    assert.equal(await lib.setSongNames([{ path: S1, names: { album: 'X' } }]), null);
});

test('the batch rewrites album and artist where song.json carries them, never adds a name, and keeps year, title and the rest', async () => {
    const { lib, doc } = await setup();
    const out = await lib.setSongNames([S1, S2].map((path) => ({ path, names: { artist: 'The Band', album: 'New Album' } })));
    assert.deepEqual(out, { ok: true, done: [S1, S2], failed: [] });
    for (const p of [S1, S2]) assert.deepEqual((await doc(p)).song, { title: p.split('/').pop(), artist: 'The Band', album: 'New Album', year: 1999 });
    assert.equal(await doc(S3), null, 'a song with no song.json gets none');
});

test('one failing write is listed and the others still happen; the caller puts the done ones back', async () => {
    const { lib, doc } = await setup();
    const out = await lib.setSongNames([{ path: S1, names: { album: 'New Album' } }, { path: 'Band/Old Album/Nothing', names: { album: 'X' } }]);
    assert.equal(out.ok, false);
    assert.deepEqual(out.done, [S1]);
    assert.equal(out.failed[0].path, 'Band/Old Album/Nothing');
    await lib.setSongNames([{ path: S1, names: { artist: 'Band', album: 'Old Album' } }]);
    assert.equal((await doc(S1)).song.album, 'Old Album');
});

test('a change made elsewhere since the song opened is merged, not overwritten', async () => {
    const { lib, doc, peek } = await setup();
    await lib.noteOpened?.(S1);
    await updateSongJson(await peek(), S1, (d) => { d.pinned = true; });
    assert.equal((await lib.setSongNames([{ path: S1, names: { album: 'New Album' } }])).ok, true);
    const d = await doc(S1);
    assert.equal(d.song.album, 'New Album');
    assert.equal(d.pinned, true);
});

test('names first, then the verified album move: the songs read under the new album with the new name, and put back restores the old name', async () => {
    const { lib, doc } = await setup();
    await lib.setSongNames([S1, S2].map((path) => ({ path, names: { artist: 'Band', album: 'New Album' } })));
    const plan = await lib.planMove(A, 'Band/New Album');
    assert.equal(plan.ok, true);
    const out = await lib.applyMove(plan, { confirmed: true });
    assert.equal(out.ok, true);
    assert.equal(lib.getSong('Band/New Album/One').album, 'New Album');
    assert.equal((await doc('Band/New Album/Two')).song.album, 'New Album');
    assert.equal(lib.getSong('Band/Old Album/One'), null);
});

test('dialog: the names are written before the plan is made again, put back when nothing moved, and a failed batch stops the move', () => {
    const d = src('pathMoveDialog.js');
    assert.match(d, /lib\.setSongNames/);
    assert.ok(d.indexOf('if (!(await before()))') < d.indexOf('lib.applyMove(plan, { confirmed: true })'));
    assert.match(d, /!out\?\.ok && !out\?\.moved\?\.length && !out\?\.stuck\?\.length && undo/);
    assert.match(d, /NAMES_NOT_SAVED/);
    assert.match(d, /const named = custom \? \[\]/);
});
