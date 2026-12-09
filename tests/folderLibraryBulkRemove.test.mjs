// Run with: node --test tests/folderLibraryBulkRemove.test.mjs
// "Delete all tabs" and "Delete album/artist" of the folder library (storage/bulkRemove.js), over the real folder library and a fake IndexedDB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { saveBookJson, newBookJson } from '../src/storage/bookJson.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { readSongJson } from '../src/storage/songJson.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const noPack = async () => { throw new Error('no pack'); };
const A = 'Band/Album/Tune', B = 'Band/Album/Other', BOOK = 'Band/Album/Books/Fake Book', SLICE = `${BOOK}/Cut`, KEPT = 'Else/Album/Song';

async function library() {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write(`${A}/Tune.gp5`, u8('score a'));            // no song.json: the folder must stay a song
    await s.write(`${A}/take.mp3`, u8('audio'));
    await s.write(`${B}/Lead/Lead.gp5`, u8('score b'));
    await s.write(`${B}/Lead/sync/rec.json`, u8('{"version":1,"anchorType":"bar","points":[]}'));
    await s.write(`${B}/song.json`, u8('{"format":"majestictab_song","version":1,"recordings":[{"id":"v","role":"original","sources":[{"type":"youtube","videoId":"abc"}]}],"selected":{"original":"v"}}'));
    await s.write(`${B}/Stems/stems.json`, u8('{"format":"majestictab_stems","version":1,"stems":[{"file":"drums.mp3"}]}'));
    await s.write(`${B}/Stems/drums.mp3`, u8('drums'));
    await s.write(`${B}/notes.jpg`, u8('picture'));
    await s.write(`${BOOK}/fake.pdf`, u8('%PDF book'));
    await saveBookJson(s, BOOK, { base: null, next: newBookJson() });
    await s.write(`${BOOK}/play.mp3`, u8('book audio'));
    await s.write(`${B}/Pack.mpak`, u8('a pack'));
    await s.write(`${SLICE}/song.json`, u8('{"format":"majestictab_song","version":1,"song":{"artist":"Band","album":"Album"}}'));
    await s.write(`${KEPT}/Song.gp5`, u8('score c'));
    s.close();
    const lib = createFolderLibrary({ storage: { getItem: () => null }, ...fake, readPack: noPack });
    await lib.refresh();
    const files = async () => { const x = createIndexedDbStore(fake); await x.open({}); return (await x.list('')).map((e) => e.path).sort(); };
    const json = async (p) => { const x = createIndexedDbStore(fake); await x.open({}); return (await readSongJson(x, p))?.doc ?? null; };
    return { lib, files, json };
}

test('delete all tabs takes the audio, videos and stems, keeps the songs, and leaves other artists alone', async () => {
    const { lib, files, json } = await library();
    const plan = await lib.planBulkRemove({ mode: 'tabs', songs: [A, B], books: [BOOK] });
    assert.equal(plan.ok, true);
    assert.equal((await lib.applyBulkRemove(plan)).done.length, 0);   // not confirmed: nothing
    const out = await lib.applyBulkRemove(plan, { confirmed: true });
    assert.deepEqual(out.failed, []);
    const left = await files();
    assert.ok(left.includes(`${B}/notes.jpg`) && left.includes(`${A}/song.json`) && left.includes(`${SLICE}/song.json`) && left.includes(`${KEPT}/Song.gp5`));
    assert.deepEqual(left.filter((p) => /\.(gp5|pdf|mp3|mpak)$/.test(p) || /\/(sync|Stems)\//.test(p)), [`${KEPT}/Song.gp5`]);
    for (const p of [A, B, SLICE]) assert.deepEqual([lib.getSong(p)?.scores, lib.getSong(p)?.recordings], [[], []], p);
    assert.deepEqual([(await json(B)).recordings, (await json(B)).selected], [[], undefined]);
    assert.equal((await lib.planBulkRemove({ mode: 'tabs', songs: [A, B, SLICE], books: [BOOK] })).ok, false);
});

test('delete artist removes its songs and books only', async () => {
    const { lib, files, json } = await library();
    const plan = await lib.planBulkRemove({ mode: 'all', songs: [A, B, SLICE], books: [BOOK] });
    assert.equal(plan.ok, true);
    const out = await lib.applyBulkRemove(plan, { confirmed: true });
    assert.deepEqual(out.failed, []);
    assert.deepEqual((await files()).filter((p) => !p.startsWith('_library/')), [`${KEPT}/Song.gp5`]);
    assert.equal(await json(A), null);
});

test('a score added again is shown even when "delete all tabs" had hidden it', async () => {
    const { lib, json } = await library();
    await lib.applyBulkRemove(await lib.planBulkRemove({ mode: 'tabs', songs: [A] }), { confirmed: true });
    const out = await lib.addMusic({ path: A, scores: [{ name: 'Tune.gp5', data: u8('score a') }] });
    assert.equal(out.ok, true);
    assert.equal(lib.getSong(A).scores.length, 1);
    assert.deepEqual((await json(A)).removed, []);
});
