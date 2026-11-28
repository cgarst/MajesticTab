// Run with: node --test tests/folderLibraryPack.test.mjs
// Wiring step 2: a song whose score is in an .mpak opens by path, the pack read in place. Fake IndexedDB; nothing runs in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { buildMpak, concatParts, sha256 } from '../src/mpak/core/index.js';
import { fileForPath, resolveByPath } from '../src/folderLibraryPath.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off

const u8 = (s) => new TextEncoder().encode(s);
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const F = 'Band/Album/Tune';

async function packBytes({ external = false } = {}) {
    const a = u8('e|---0---|'), b = u8('second score text');
    const audio = new Uint8Array(400000).map((_, i) => i % 251);
    const sync = u8(JSON.stringify({ version: 1, recording: 'r1', anchorType: 'bar', points: [{ timeMs: 0, bar: 0, occurrence: 0, pos: 0, source: 'manual' }, { timeMs: 900, bar: 1, occurrence: 0, pos: 0, source: 'manual' }] }));
    const manifest = {
        format: 'mpak', version: 1, id: 'real-1', song: { title: 'Tune', artist: 'Band' },
        scores: [
            { id: 'main', path: 'score/a.txt', format: 'txt', sha256: await sha256(a), size: a.length },
            external ? { id: 'ext', externalPath: 'x.pdf', format: 'pdf', sha256: 'c'.repeat(64) }
                : { id: 'two', path: 'score/b.txt', format: 'txt', sha256: await sha256(b), size: b.length },
        ],
        recordings: [{ id: 'r1', role: 'original', sources: [{ type: 'file', path: 'audio/a.bin', size: audio.length, sha256: await sha256(audio) }], sync: { main: 'sync/r1.json' } }],
        entries: { 'sync/r1.json': { size: sync.length, sha256: await sha256(sync) } },
    };
    const files = { 'score/a.txt': a, 'audio/a.bin': audio, 'sync/r1.json': sync };
    if (!external) files['score/b.txt'] = b;
    return { bytes: await concatParts((await buildMpak(manifest, files)).parts), shaA: await sha256(a), shaB: await sha256(b) };
}

async function library(on = true, opts) {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    const p = await packBytes(opts);
    await s.write(`${F}/Tune.mpak`, p.bytes);
    s.close();
    const lib = createFolderLibrary({ storage: flag(on), ...fake });
    await lib.refresh();
    const listing = async () => { const t = createIndexedDbStore(fake); await t.open({}); const l = JSON.stringify(await t.list('')); t.close(); return l; };
    return { lib, listing, bytesLength: p.bytes.length, ...p };
}

test('a pack score opens by path, read in place: the score bytes only, no audio, nothing written', async () => {
    const { lib, listing, bytesLength, shaA } = await library();
    const before = await listing();
    const r = resolveByPath(F, shaA, lib);
    assert.equal(r.scoreBytesRef.kind, 'pack');
    assert.equal(r.syncFor(r.view, 'r1', shaA).points, 2, 'the in-pack sync is the mapping source');
    // spy on reads through the library's source
    const src = await lib.fileSource(`${F}/Tune.mpak`);
    let most = 0;
    const lib2 = { ...lib, enabled: true, getSong: (p) => lib.getSong(p), fileSource: async (p) => { const s = await lib.fileSource(p); return { ...s, read: async (a, b) => { most = Math.max(most, b - a); return s.read(a, b); } }; } };
    const f = await fileForPath(F, shaA, lib2);
    assert.equal(new TextDecoder().decode(new Uint8Array(await f.arrayBuffer())), 'e|---0---|');
    assert.deepEqual([f.librarySongId, f.tabId, f.songTitle, f.artist], [F, shaA, 'Tune', 'Band']);
    assert.ok(most < bytesLength / 2, 'no read of the audio-sized part of the archive');
    assert.equal(f.mpakStandalone, undefined);
    assert.equal(f.mpakPackId, undefined);
    assert.equal(src.size, bytesLength);
    assert.equal(await listing(), before, 'the folder holds exactly what it held');
});

test('the merged view decides which score of the pack opens', async () => {
    const { lib, shaB } = await library();
    const f = await fileForPath(F, shaB, lib);
    assert.equal(new TextDecoder().decode(new Uint8Array(await f.arrayBuffer())), 'second score text');
    assert.equal(f.tabId, shaB);
});

test('a pack whose chosen score is kept outside it gives null (the caller reports it), not another score', async () => {
    const { lib } = await library(true, { external: true });
    assert.equal(await fileForPath(F, 'ext', lib), null);
});

test('flag off: no pack is read, no source is offered', () => noLibrary(async () => {
    const { lib } = await library(false);
    assert.equal(await fileForPath(F, null, lib), null);
    assert.equal(await lib.fileSource(`${F}/Tune.mpak`), null);
}));

test('wiring: the pack write paths refuse a path id behind pathLibrary, the old code unchanged after', () => {
    const m = readFileSync(new URL('../src/mpak.js', import.meta.url), 'utf8');
    assert.match(m, /export async function applyMpakExtras\(data, opened, options = \{\}\) \{\n    if \(pathLibrary\(options\.songId\)\) return;[^\n]*\n    const \{ saveAudioFile/);
    assert.match(m, /    if \(pathLibrary\(targetSongId\)\) return null;[^\n]*\n    const \{ getSongById, findSongByPackId/);
});
