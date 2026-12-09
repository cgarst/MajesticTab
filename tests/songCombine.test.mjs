// Run with: node --test tests/songCombine.test.mjs
// Combining two song folders into one (storage/songCombine.js), on a real disk and through the folder library.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { createNativeFolderStore } from '../src/storage/folderStore.js';
import { saveSongJson, newSongJson, readSongJson } from '../src/storage/songJson.js';
import { saveSetlist, listRecords } from '../src/storage/libraryRecords.js';
import { planSongCombine, runSongCombine, fillEmpty } from '../src/storage/songCombine.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { nodeTauriFs } from './storage/fakes.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const A = 'Band/Album/One Two_', B = 'Band/Album/One_ Two';
const json = (extra) => ({ base: null, next: { ...newSongJson(), ...extra } });

test('a filled value is taken over an empty one; the song already there keeps its own', () => {
    assert.deepEqual(fillEmpty({ title: 'Kept', year: null, tags: [], pinned: false }, { title: 'Other', year: 1999, tags: ['a'], pinned: true, length: 5 }), { title: 'Kept', year: 1999, tags: ['a'], pinned: false, length: 5 });
});

test('an empty song and a tab song become one, and the setlist follows', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await saveSongJson(s, B, json({ song: { title: 'One: Two', year: 1992 } }));
    await s.write(`${A}/a.gp5`, u8('score'));
    await saveSongJson(s, A, json({ song: { year: 2001, trackNumber: 4 }, pinned: true }));
    await saveSetlist(s, 'set1', (d) => { d.name = 'Set'; d.entries = [{ id: 'e1', path: A, sha256: null }]; return d; });
    s.close();
    const lib = createFolderLibrary({ storage: { getItem: () => null }, deviceId: 'd', ...fake });
    await lib.refresh();
    const plan = await lib.planCombine(A, B);
    assert.equal(plan.ok, true);
    assert.equal((await lib.applyCombine(plan)).reason, 'not-confirmed');
    assert.equal((await lib.applyCombine(plan, { confirmed: true, typed: { names: { title: 'One: Two', artist: 'Band', album: 'Album' } } })).ok, true);
    assert.deepEqual(lib.listSongs().map((v) => v.path), [B]);
    const t = createIndexedDbStore(fake);
    await t.open({});
    const doc = (await readSongJson(t, B)).doc;
    assert.deepEqual(doc.song, { title: 'One: Two', year: 1992, trackNumber: 4 });
    assert.equal(doc.pinned, true);
    assert.ok(await t.stat(`${B}/a.gp5`));
    assert.equal((await listRecords(t, 'setlist')).records[0].doc.entries[0].path, B);
});

test('files in both: the same bytes are kept once, different ones are both kept and the references follow', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-combine-'));
    try {
        const s = createNativeFolderStore(dir, { fs: nodeTauriFs, rootName: null });
        await s.open({ create: true });
        await s.write(`${A}/same.gp5`, u8('same'));
        await s.write(`${B}/same.gp5`, u8('same'));
        await s.write(`${A}/take.mp3`, u8('mine'));
        await s.write(`${B}/take.mp3`, u8('theirs'));
        await saveSongJson(s, A, json({ recordings: [{ id: 'r1', sources: [{ type: 'file', path: 'take.mp3' }] }] }));
        const plan = await planSongCombine(s, { from: A, to: B });
        assert.equal((await runSongCombine(s, plan, { confirmed: true })).ok, true);
        assert.deepEqual((await s.list('')).map((e) => e.path).sort(), [`${B}/same.gp5`, `${B}/song.json`, `${B}/take (2).mp3`, `${B}/take.mp3`]);
        assert.equal((await readSongJson(s, B)).doc.recordings[0].sources[0].path, 'take (2).mp3');
    } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});
