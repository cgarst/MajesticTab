// Run with: node --test tests/unpackMpakScore.test.mjs
// One score read from a pack (what a library song opens) must be the file the whole unpack gives, without reading the rest.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/packWasm.mjs';
import { buildMpak, concatParts } from '../src/mpak/pack.js';
import { unpackMpak, unpackMpakScore } from '../src/mpak.js';
import { sha256 } from '../src/utils/sha256.js';

const text = (s) => new TextEncoder().encode(s);

async function longPack(change = (x) => x) {
    const first = text('e|---0---|');
    const big = new Uint8Array(400000);
    for (let at = 0; at < big.length; at += 65536) crypto.getRandomValues(big.subarray(at, at + 65536));   // bytes that do not compress
    const entry = async (id, path, bytes) => ({ id, path, format: path.split('.').pop(), sha256: await sha256(bytes), size: bytes.length });
    const manifest = change({ format: 'mpak', version: 1, id: 'real-1', song: { title: 'Long', artist: 'Band' }, scores: [await entry('main', 'score/a.txt', first), await entry('parts', 'score/b.pdf', big)] });
    const pack = await concatParts((await buildMpak(manifest, { 'score/a.txt': first, 'score/b.pdf': big })).parts);
    const source = { name: 'Long.mpak', size: pack.length, largest: 0, read: async (start, end) => { source.largest = Math.max(source.largest, end - start); return pack.subarray(start, end); } };
    return { pack, source, big };
}

test('opening a pack reads the score it shows, and another one only when it is asked for', async () => {
    const { source, big } = await longPack();
    const { tabFile, otherScores, opened } = await unpackMpak(source);
    assert.equal(await tabFile.text(), 'e|---0---|');
    assert.ok(source.largest < big.length, `a read of ${source.largest} bytes took another score`);
    assert.deepEqual(otherScores.map((o) => [o.score.id, o.file]), [['parts', null]]);
    const [a, b] = await Promise.all([otherScores[0].open(), otherScores[0].open()]);
    assert.equal(a, b, 'asked for twice, it is one file');
    assert.equal(otherScores[0].file, a);
    assert.deepEqual(new Uint8Array(await a.arrayBuffer()), big);
    assert.deepEqual(opened.warnings, []);
});

test('a score that is not what the manifest says is still reported, when it is read', async () => {
    const { source } = await longPack((m) => { m.scores[1].sha256 = 'a'.repeat(64); return m; });
    const { otherScores, opened } = await unpackMpak(source);
    await otherScores[0].open();
    assert.deepEqual(opened.warnings, ['score sha256 mismatch: score/b.pdf']);
});

test('a pack that lacks the file of a score is refused when it opens', async () => {
    const { pack } = await longPack();
    const name = text('score/b.pdf');   // renamed in the archive, in its own header and in the directory
    for (let at = 0; at < pack.length - name.length; at++) if (name.every((c, i) => pack[at + i] === c)) pack[at + name.length - 5] = 0x63;
    await assert.rejects(unpackMpak(pack), /missing entry score\/b\.pdf/);
});

test('a single score is the file the whole unpack gives, and the other scores are not read', async () => {
    const first = text('e|---0---|');
    const big = new Uint8Array(400000);
    for (let at = 0; at < big.length; at += 65536) crypto.getRandomValues(big.subarray(at, at + 65536));   // bytes that do not compress
    const entry = async (id, path, bytes, extra) => ({ id, path, format: path.split('.').pop(), sha256: await sha256(bytes), size: bytes.length, ...extra });
    const manifest = { format: 'mpak', version: 1, id: 'real-1', song: { title: 'Long', artist: 'Band' },
        scores: [await entry('main', 'score/a.txt', first, { label: 'Lead' }), await entry('parts', 'score/b.pdf', big, { startPage: 2, endPage: 3 })] };
    const pack = await concatParts((await buildMpak(manifest, { 'score/a.txt': first, 'score/b.pdf': big })).parts);
    let largest = 0;
    const source = { name: 'Long.mpak', size: pack.length, read: async (start, end) => { largest = Math.max(largest, end - start); return pack.subarray(start, end); } };

    const whole = await unpackMpak(pack);
    const { score, tabFile } = await unpackMpakScore(source, 'main');
    assert.equal(score.id, 'main');
    assert.ok(largest < big.length, `a read of ${largest} bytes took another score`);
    for (const key of ['name', 'type', 'size', 'contentSha256', 'mpakLabel', 'mpakId']) assert.deepEqual(tabFile[key], whole.tabFile[key], key);
    assert.deepEqual(tabFile.mpakSong, whole.tabFile.mpakSong);

    const other = (await unpackMpakScore(source, 'parts')).tabFile;
    assert.deepEqual([other.startPage, other.endPage, other.size], [2, 3, big.length]);
    assert.equal(await unpackMpakScore(source, 'missing'), null);
});
