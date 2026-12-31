// Run with: node --test tests/mpakPack.test.mjs
// The boundary between the page and the .mpak code (src/mpak/pack.js and library-read/src/wasm.rs): reading by range, reading what a
// source cannot give, hostile and broken archives, and the writer's parts.
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMpak, bytesSource, concatParts, entryStream, openMpak, readDirectory, readEntry, zipParts, MpakError } from '../src/mpak/pack.js';
import { scoreEntry } from './helpers/scoreEntry.mjs';

const u8 = (s) => new TextEncoder().encode(s);
const json = (o) => u8(JSON.stringify(o));
const zip = async (files, options) => concatParts((await zipParts(files.map(([name, data, store]) => ({ name, data, store })), { unchecked: true, ...options })).parts);

async function fixture({ audio = 4, title = 'T', options } = {}) {
    const score = u8('score');
    const manifest = {
        format: 'mpak', version: 1, song: { title }, scores: [{ id: 's', ...await scoreEntry('score/a.gp5', score) }],
        recordings: [{ id: 'r', role: 'original', sources: [{ type: 'file', path: 'audio/a.flac' }], sync: { s: 'sync/r.json' } }],
    };
    const sync = { version: 1, recording: 'r', score: 's', anchorType: 'bar', points: [{ timeMs: 0, bar: 0 }, { timeMs: 900, bar: 1 }] };
    const built = await buildMpak(manifest, { 'score/a.gp5': score, 'sync/r.json': json(sync), 'audio/a.flac': new Uint8Array(audio).fill(7) }, options);
    return { manifest, sync, bytes: await concatParts(built.parts) };
}

test('a large pack is opened by range and its audio is streamed', async () => {
    const { bytes, sync } = await fixture({ audio: 8 << 20 });
    let read = 0;
    const source = { size: bytes.length, read: async (start, end) => { read += end - start; return bytes.subarray(start, end); } };
    const opened = await openMpak(source);
    assert.ok(read < 100_000, `read ${read} bytes to open`);
    assert.deepEqual(opened.warnings, []);
    assert.deepEqual(opened.sync('r'), sync);
    let total = 0;
    for await (const chunk of opened.stream('audio/a.flac')) total += chunk.length;
    assert.equal(total, 8 << 20);
    assert.equal((await opened.file('audio/a.flac'))[100], 7);
});

test('a deflated entry is inflated and checked, whole and as a stream', async () => {
    const data = u8('abc'.repeat(200000));
    const archive = await zip([['big.txt', data]]);
    const [entry] = await readDirectory(bytesSource(archive));
    assert.equal(entry.method, 8);
    assert.deepEqual(await readEntry(bytesSource(archive), entry, { limits: { maxRatio: 100000 } }), data);
    await assert.rejects(readEntry(bytesSource(archive), entry, { maxSize: 10 }), /entry too large: big\.txt/);
    await assert.rejects(readEntry(bytesSource(archive), entry, { limits: { maxRatio: 2 } }), /exceeds size or ratio limit: big\.txt/);
    await assert.rejects(new Response(entryStream(bytesSource(archive), { ...entry, crc: entry.crc ^ 1 }, { limits: { maxRatio: 100000 } })).arrayBuffer(), /crc mismatch: big\.txt/);
});

test('ZIP64 records are written and read', async () => {
    const { bytes } = await fixture({ options: { zip64Threshold: 16 } });
    assert.deepEqual((await openMpak(bytesSource(bytes))).warnings, []);
});

test('hostile names and too many entries are refused', async () => {
    for (const name of ['../evil', '/abs', 'a/../../b', 'a\\b', 'ctl\u0001']) {
        await assert.rejects(readDirectory(bytesSource(await zip([[name, u8('x')]]))), /bad entry name/);
        await assert.rejects(zipParts([{ name, data: u8('x') }]), /bad entry name/);
    }
    await assert.rejects(readDirectory(bytesSource(await zip([['A', u8('x')], ['a', u8('y')]]))), /duplicate entry name: a/);
    await assert.rejects(readDirectory(bytesSource(await zip(Array.from({ length: 1001 }, (_, i) => [`f${i}`, u8('')])))), /too many entries \(1001\)/);
});

test('a truncated or damaged pack is refused with a pack error, never a crash', async () => {
    const { bytes } = await fixture();
    for (let length = 0; length < bytes.length; length += 7) await assert.rejects(openMpak(bytesSource(bytes.subarray(0, length))), MpakError);
    for (let at = 0; at < bytes.length; at += 3) {
        const damaged = bytes.slice();
        damaged[at] ^= 0xff;
        try { await openMpak(bytesSource(damaged)); } catch (err) { assert.ok(err instanceof MpakError, `${at}: ${err.stack}`); assert.doesNotMatch(err.message, /could not be processed/); }
    }
});

test("a source that cannot give a range: the source's error, or a warning for a sync file", async () => {
    const { bytes } = await fixture({ audio: 100_000 });   // so the end of the archive, read first, holds neither file
    const entries = await readDirectory(bytesSource(bytes));
    const failing = (name) => {
        const at = entries.find((e) => e.name === name).dataStart;
        return { size: bytes.length, read: async (start, end) => { if (start === at) throw new TypeError('disk gone'); return bytes.subarray(start, end); } };
    };
    await assert.rejects(openMpak(failing('score/a.gp5')), { name: 'TypeError', message: 'disk gone' });
    const opened = await openMpak(failing('sync/r.json'));
    assert.deepEqual(opened.warnings, ['sync/r.json: disk gone']);
    assert.equal(opened.sync('r'), null);
});

test('half a surrogate pair in a title does not refuse the pack', async () => {
    const { bytes } = await fixture({ title: 'cut \ud83c' });
    assert.equal((await openMpak(bytesSource(bytes))).manifest.song.title, 'cut \ud83c');
});
