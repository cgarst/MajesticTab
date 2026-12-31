// Run with: node --test tests/storageStreamFiles.test.mjs
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from './helpers/memoryStore.js';
import { chunksOf, tee, hashStored, hashChunks } from '../src/storage/streamFiles.js';
import { createSha256 } from '../src/storage/sha256Stream.js';
import { sha256 } from '../src/utils/sha256.js';
import { writeBackup, openBackup, blobSource } from '../src/storage/mtbackup.js';
import { emptyLibraryDoc, toProfileDoc } from '../src/storage/libraryDocs.js';

const big = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => (i * 7) % 251);

test('hashStored hashes a stored file in pieces, on a store with and without native streaming', async () => {
    for (const caps of [{}, { stream: false }]) {
        const s = createMemoryStore({ capabilities: caps }); await s.open({ create: true });
        await s.write('a/big.bin', big);
        assert.deepEqual(await hashStored(s, 'a/big.bin', { chunkSize: 100000 }), { size: big.length, sha256: await sha256(big) });
    }
});

test('tee passes the chunks on while it hashes and counts them; chunksOf reads a ReadableStream and cancels on an early exit', async () => {
    const stream = () => new ReadableStream({ start(c) { for (let i = 0; i < big.length; i += 500000) c.enqueue(big.subarray(i, i + 500000)); c.close(); } });
    const h = createSha256(), counter = { size: 0 };
    let seen = 0;
    for await (const c of tee(chunksOf(stream()), h, counter)) seen += c.length;
    assert.equal(seen, big.length);
    assert.equal(counter.size, big.length);
    assert.equal(h.digest(), await sha256(big));
    assert.deepEqual(await hashChunks(chunksOf(stream())), { size: big.length, sha256: await sha256(big) });
    let cancelled = false;
    const s2 = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(10)); }, cancel() { cancelled = true; } });
    for await (const _ of chunksOf(s2)) break;
    assert.equal(cancelled, true);
});

test('a backup entry is read in pieces whose CRC is checked at the end', async () => {
    const blob = await writeBackup({ libraryDoc: emptyLibraryDoc(), profileDoc: toProfileDoc({}), tree: { files: [{ path: 'A/B/C/big.bin', sha256: await sha256(big), data: new Blob([big]) }] } });
    const opened = await openBackup(blobSource(blob));
    assert.deepEqual(await hashChunks(opened.chunks(opened.tree[0])), { size: big.length, sha256: await sha256(big) });
    // flip a byte inside the stored entry: the stream fails when it ends
    const bytes = new Uint8Array(await blob.arrayBuffer());
    bytes[Math.floor(bytes.length / 2)] ^= 1;
    const bad = await openBackup(blobSource(new Blob([bytes])));
    await assert.rejects(() => hashChunks(bad.chunks(bad.tree[0])), /crc mismatch/);
});
