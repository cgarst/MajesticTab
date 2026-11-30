// Run with: node --test tests/storageMemory.test.mjs
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { runConformance } from './storage/conformance.mjs';

runConformance('memory store', async () => {
    const s = createMemoryStore();
    await s.open({ create: true });
    return s;
});

// The same suite on a memory store with no native move, so moveFile takes the copy, verify, delete path
runConformance('memory store without native move', async () => {
    const s = createMemoryStore({ capabilities: { move: false } });
    await s.open({ create: true });
    return s;
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { moveFile, ConflictError, StorageError } from '../src/storage/contract.js';

const plain = () => createMemoryStore({ capabilities: { move: false } });

test('moveFile fallback: a copy that cannot be verified is removed and the source is kept', async () => {
    const s = plain();
    await s.write('a.bin', new Uint8Array([1, 2, 3]));
    const realWrite = s.write.bind(s);
    s.write = (path, bytes, o) => realWrite(path, bytes.slice(0, 2), o);     // a store that truncates
    await assert.rejects(() => moveFile(s, 'a.bin', 'b.bin'), StorageError);
    assert.deepEqual([...await s.read('a.bin')], [1, 2, 3]);
    assert.equal(await s.stat('b.bin'), null);
});

test('moveFile fallback: a source changed during the copy is kept and reported as a conflict', async () => {
    const s = plain();
    await s.write('a.bin', new Uint8Array([1]));
    const realRead = s.read.bind(s);
    s.read = async (p, o) => { const out = await realRead(p, o); await s.write('a.bin', new Uint8Array([9])); return out; };
    await assert.rejects(() => moveFile(s, 'a.bin', 'b.bin'), ConflictError);
    assert.deepEqual([...await s.read('a.bin')], [9]);
    assert.equal(await s.stat('b.bin'), null);
});

test('moveFile fallback: the source is not deleted when the destination write fails', async () => {
    const s = plain();
    await s.write('a.bin', new Uint8Array([1]));
    s.failNext('write', new Error('offline'), 'b.bin');
    await assert.rejects(() => moveFile(s, 'a.bin', 'b.bin'), /offline/);
    assert.ok(await s.stat('a.bin'));
});

test('native move records one removal and one change in the feed', async () => {
    const s = createMemoryStore();
    await s.write('a.bin', new Uint8Array([1]));
    const { token } = await s.changesSince(null);
    await moveFile(s, 'a.bin', 'b.bin');
    const byPath = Object.fromEntries((await s.changesSince(token)).changes.map((c) => [c.path, c.kind]));
    assert.deepEqual(byPath, { 'a.bin': 'removed', 'b.bin': 'changed' });
});

// ... and with no native streaming, so readChunks and writeChunks take their fallbacks
runConformance('memory store without native streaming', async () => {
    const s = createMemoryStore({ capabilities: { stream: false } });
    await s.open({ create: true });
    return s;
});
