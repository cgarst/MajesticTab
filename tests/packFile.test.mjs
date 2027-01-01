// Run with: node --test tests/packFile.test.mjs
// A .mpak goes into the library in pieces: never held whole, checked before anything is written, kept byte for byte.
import './helpers/packWasm.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from './helpers/memoryStore.js';
import { buildMpak, concatParts } from '../src/mpak/pack.js';
import { addToSongFolder } from '../src/storage/songFolderAdd.js';
import { replaceScoreFile } from '../src/storage/songFolderReplace.js';
import { readSongJson } from '../src/storage/songJson.js';
import { unpackMpak } from '../src/mpak.js';
import { sha256 } from '../src/utils/sha256.js';

const MB = 1 << 20;
const u8 = (s) => new TextEncoder().encode(s);
const noise = (n) => { const b = new Uint8Array(n); for (let at = 0; at < n; at += 65536) crypto.getRandomValues(b.subarray(at, at + 65536)); return b; };
const song = { artist: 'Dream Theater', album: 'EP', title: 'Seasons' };
const DIR = 'Dream Theater/EP/Seasons';

async function makePack(tab = 'e|---0---|') {
    const files = { 'score/a.txt': u8(tab), 'score/b.pdf': noise(300000), 'audio/mix.mp3': noise(5 * MB) };
    const score = async (id, path) => ({ id, path, format: path.split('.').pop(), sha256: await sha256(files[path]), size: files[path].length });
    const manifest = { format: 'mpak', version: 1, id: 'p-1', song, scores: [await score('main', 'score/a.txt'), await score('parts', 'score/b.pdf')],
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'audio/mix.mp3', mime: 'audio/mpeg', size: files['audio/mix.mp3'].length }] }] };
    return { bytes: await concatParts((await buildMpak(manifest, files)).parts), files, manifest };
}
/** A pack that can only be read in pieces, like one on disk, noting the largest. */
const onDisk = (bytes, name = 'Seasons.mpak') => {
    const file = { name, size: bytes.length, largest: 0, read: async (start, end) => { file.largest = Math.max(file.largest, end - start); return bytes.slice(start, end); } };
    return file;
};
async function newStore() {
    const store = createMemoryStore();
    await store.open({ create: true });
    return store;
}
const find = (bytes, part) => { const head = part.subarray(0, 16); for (let at = 0; ; at++) if (head.every((c, i) => bytes[at + i] === c)) return at; };
const mpaks = async (store) => (await store.list(`${DIR}/`)).filter((e) => e.path.endsWith('.mpak')).map((e) => e.path);

test('a pack is added in pieces, byte for byte, with its scores and recordings listed', async () => {
    const store = await newStore();
    const { bytes, manifest } = await makePack();
    const file = onDisk(bytes);
    const out = await addToSongFolder(store, { song, pack: { name: file.name, file, scoreHashes: manifest.scores.map((s) => s.sha256) } });
    assert.deepEqual(out.pack, { file: 'Seasons.mpak', added: true });
    assert.ok(file.largest <= MB, `a read of ${file.largest} bytes`);
    assert.deepEqual(await store.read(`${DIR}/Seasons.mpak`), bytes);
    const { size, summary } = (await readSongJson(store, DIR)).doc.index.packSummaries['Seasons.mpak'];
    assert.equal(size, bytes.length);
    assert.deepEqual([summary.scores.map((s) => s.id), summary.recordings.map((r) => r.id)], [['main', 'parts'], ['r1']]);
});

test('a store that does not stream gets the pack in one write', async () => {
    const store = await newStore();
    store.capabilities = { ...store.capabilities, stream: false };
    const { bytes } = await makePack();
    assert.equal((await addToSongFolder(store, { song, pack: { name: 'Seasons.mpak', file: onDisk(bytes) } })).ok, true);
    assert.deepEqual(await store.read(`${DIR}/Seasons.mpak`), bytes);
});

test('the same pack is not added twice, and one of the same size that differs is', async () => {
    const store = await newStore();
    const { bytes } = await makePack();
    const add = (data) => addToSongFolder(store, { song, known: [DIR], pack: { name: 'Seasons.mpak', file: onDisk(data) } });
    await add(bytes);
    assert.deepEqual((await add(bytes)).pack, { file: 'Seasons.mpak', added: false });
    const other = bytes.slice();
    other[3 * MB] ^= 1;   // one byte of the audio
    assert.equal((await add(other)).pack.added, true);
    assert.equal((await mpaks(store)).length, 2);
});

test('a pack with a damaged score is refused before anything is written, and does not replace a good one', async () => {
    const store = await newStore();
    const { bytes, files } = await makePack();
    const broken = bytes.slice();
    broken[find(bytes, files['score/b.pdf']) + 1000] ^= 1;
    const out = await addToSongFolder(store, { song, pack: { name: 'Seasons.mpak', file: onDisk(broken) } });
    assert.equal(out.ok, false);
    assert.deepEqual(await store.list(''), []);

    await addToSongFolder(store, { song, pack: { name: 'Seasons.mpak', file: onDisk(bytes) } });
    assert.equal((await replaceScoreFile(store, DIR, { rel: 'Seasons.mpak', file: onDisk(broken), moved: [] })).ok, false);
    assert.deepEqual(await store.read(`${DIR}/Seasons.mpak`), bytes);
});

test('a newer pack replaces the old one in pieces', async () => {
    const store = await newStore();
    await addToSongFolder(store, { song, pack: { name: 'Seasons.mpak', file: onDisk((await makePack()).bytes) } });
    const { bytes } = await makePack('e|---1---|');
    const file = onDisk(bytes);
    const out = await replaceScoreFile(store, DIR, { rel: 'Seasons.mpak', file, moved: [] });
    assert.deepEqual([out.ok, out.changed], [true, true]);
    assert.ok(file.largest <= MB);
    assert.deepEqual(await store.read(`${DIR}/Seasons.mpak`), bytes);
});

test('a pack the system opened the app with is kept as a pack, not as its score alone', async () => {
    const { bytes } = await makePack();
    const file = onDisk(bytes);
    assert.equal((await unpackMpak(file)).packFile, file);
    assert.equal((await unpackMpak(bytes)).packFile, null, 'bare bytes have no name to keep');
});
