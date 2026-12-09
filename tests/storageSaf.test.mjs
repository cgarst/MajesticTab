// tests/storageSaf.test.mjs
// The folder store for a folder chosen with Android's folder picker (src/storage/safFolderStore.js): the shared conformance suite, then what the
// provider layer forces (numbering of taken names, a rename that may number, replace-on-write, no seek, kept directory reads, a revoked grant).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSafFolderStore, FolderAccessLostError, IN_PLACE_MAX } from '../src/storage/safFolderStore.js';
import { ConflictError, NotFoundError, StorageError } from '../src/storage/contract.js';
import { runConformance } from './storage/conformance.mjs';
import { makeFakeAfs } from './storage/fakeAfs.mjs';

const fresh = (opts) => {
    const fake = makeFakeAfs(opts);
    const store = createSafFolderStore(fake.root, { afs: fake.afs });
    return { fake, store };
};

runConformance('android folder store (provider refuses a taken rename)', async () => { const { store } = fresh(); await store.open(); return store; });
runConformance('android folder store (provider numbers a taken rename)', async () => { const { store } = fresh({ renamePolicy: 'number' }); await store.open(); return store; });

test('saf: a taken name is never numbered: a file that appeared meanwhile is a conflict, and no stray copy is left', async () => {
    const { fake, store } = fresh();
    await store.open();
    await store.write('a/x.bin', new Uint8Array([1]));
    // a sync tool adds the name between the store's check and its create: the store's check reads fresh, so it sees the file and overwrites; force the race on create itself
    const real = fake.afs.createNewFile;
    fake.afs.createNewFile = async (base, rel, mime) => { fake.externalWrite('a/y.bin', [9]); return real(base, rel, mime); };
    await assert.rejects(() => store.write('a/y.bin', new Uint8Array([2])), ConflictError);
    assert.deepEqual(fake.names('a'), ['x.bin', 'y.bin']);
    assert.deepEqual([...fake.bytesOf('a/y.bin')], [9]);
});

test('saf: a small file is rewritten in place (one modification, no delete), and a smaller write leaves no stale tail', async () => {
    const { fake, store } = fresh();
    await store.open();
    await store.write('s.json', new Uint8Array(1000).fill(7));
    fake.afs.calls.length = 0;
    await store.write('s.json', new Uint8Array([1, 2, 3]));
    assert.deepEqual([...fake.bytesOf('s.json')], [1, 2, 3]);
    assert.ok(!fake.afs.calls.includes('removeFile') && !fake.afs.calls.includes('renameFile'));
    assert.deepEqual(fake.names(), ['s.json']);
});

test('saf: a large file goes to .part, replaces the target, and leaves no .part behind', async () => {
    const { fake, store } = fresh();
    await store.open();
    const big = new Uint8Array(IN_PLACE_MAX + 10).fill(5);
    await store.write('big.bin', new Uint8Array([1]));
    fake.afs.calls.length = 0;
    const out = await store.write('big.bin', big);
    assert.ok(fake.afs.calls.includes('renameFile') && fake.afs.calls.includes('removeFile'));
    assert.deepEqual(fake.names(), ['big.bin']);
    assert.equal(fake.bytesOf('big.bin').length, big.length);
    assert.equal((await store.stat('big.bin')).version, out.version);
});

test('saf: when the rename after the delete fails, the finished .part stays and the error says so', async () => {
    const { fake, store } = fresh();
    await store.open();
    await store.write('big.bin', new Uint8Array([1]));
    fake.afs.renameFile = async () => { throw new Error('provider says no'); };
    await assert.rejects(() => store.write('big.bin', new Uint8Array(IN_PLACE_MAX + 1).fill(2)), /big\.bin\.part/);
    assert.deepEqual(fake.names(), ['big.bin.part']);
    assert.equal(fake.bytesOf('big.bin.part').length, IN_PLACE_MAX + 1);
});

test('saf: a provider that numbers the rename is reported, not accepted as the file', async () => {
    const { fake, store } = fresh({ renamePolicy: 'number' });
    await store.open();
    await store.write('big.bin', new Uint8Array([1]));
    const realRemove = fake.afs.removeFile;
    // the delete of the old file does not take effect before the rename (a lagging cloud provider)
    fake.afs.removeFile = async (u) => { if (fake.afs.calls.filter((c) => c === 'removeFile').length === 0) { fake.afs.calls.push('removeFile'); return; } return realRemove(u); };
    await assert.rejects(() => store.write('big.bin', new Uint8Array(IN_PLACE_MAX + 1).fill(2)), StorageError);
});

test('saf: a stale .part from an earlier crash is replaced, and a listing never shows .part files or hidden names', async () => {
    const { fake, store } = fresh();
    await store.open();
    fake.externalWrite('t.bin.part', [1, 2, 3]);
    fake.externalWrite('.stfolder/x', [1]);
    fake.externalWrite('.hidden.gp5', [1]);
    fake.externalWrite('real.gp5', [1]);
    await store.write('t.bin', new Uint8Array(IN_PLACE_MAX + 1));
    assert.deepEqual((await store.list()).map((e) => e.path).sort(), ['real.gp5', 't.bin']);
    assert.ok(!fake.names().includes('t.bin.part'));
});

test('saf: a range of a large file streams from the start and stops at the range; no whole read', async () => {
    const { fake, store } = fresh({ chunk: 100 });
    await store.open();
    const data = new Uint8Array(300).map((_, i) => i % 251);
    fake.externalWrite('r.bin', data);
    const pieces = [];
    for await (const c of store.readChunks('r.bin', { range: { start: 150, end: 260 }, chunkSize: 40 })) pieces.push(c);
    assert.deepEqual(Buffer.concat(pieces), Buffer.from(data.subarray(150, 260)));
    assert.ok(!fake.afs.calls.includes('readFile'));
});

test('saf: range reads of one file read it once (a pack summary asks for several)', async () => {
    const { fake, store } = fresh();
    await store.open();
    fake.externalWrite('p.mpak', new Uint8Array(1000).map((_, i) => i % 256));
    fake.afs.calls.length = 0;
    await store.read('p.mpak', { range: { start: 0, end: 10 } });
    await store.read('p.mpak', { range: { start: 900, end: 1000 } });
    assert.equal(fake.afs.calls.filter((c) => c === 'readFile').length, 1);
});

test('saf: a file a sync tool added or removed behind the app is found, and a removed one is not a stale hit', async () => {
    const { fake, store } = fresh();
    await store.open();
    await store.write('a/one.bin', new Uint8Array([1]));
    await store.stat('a/one.bin');                     // the directory is kept now
    fake.externalWrite('a/two.bin', [2]);
    assert.deepEqual([...await store.read('a/two.bin')], [2]);       // a miss reads the directory again
    fake.externalRemove('a/one.bin');
    assert.equal(await store.stat('a/one.bin'), null);
    await assert.rejects(() => store.read('a/one.bin'), NotFoundError);
    assert.deepEqual((await store.list()).map((e) => e.path), ['a/two.bin']);
});

test('saf: the version follows the provider\'s time in milliseconds and the size', async () => {
    const { fake, store } = fresh();
    await store.open();
    fake.externalWrite('v.bin', [1, 2, 3]);
    const [e] = await store.list();
    assert.match(e.version, /^\d{13}:3$/);
    assert.equal(e.modifiedTime, new Date(Number(e.version.split(':')[0])).toISOString());
});

test('saf: a revoked grant is a FolderAccessLostError, not a missing library', async () => {
    const { fake, store } = fresh();
    await store.open();
    await store.write('a.bin', new Uint8Array([1]));
    fake.state.revoked = true;
    await assert.rejects(() => store.list(), FolderAccessLostError);
    await assert.rejects(() => store.open(), FolderAccessLostError);
});

test('saf: an empty folder left by a delete is removed, up to the root', async () => {
    const { fake, store } = fresh();
    await store.open();
    await store.write('x/y/z.bin', new Uint8Array([1]));
    fake.externalWrite('x/.DS_Store', [1]);
    assert.equal(await store.delete('x/y/z.bin'), true);
    assert.deepEqual(fake.names(), []);
});

test('saf: a move in one folder is a rename; across folders it is a provider copy and the original goes after its size is checked', async () => {
    const { fake, store } = fresh();
    await store.open();
    await store.write('a/f.bin', new Uint8Array([4, 5, 6]));
    fake.afs.calls.length = 0;
    await store.move('a/f.bin', 'a/g.bin');
    assert.ok(fake.afs.calls.includes('renameFile') && !fake.afs.calls.includes('readFile'));
    await store.move('a/g.bin', 'b/g.bin');
    assert.ok(fake.afs.calls.includes('copyFile') && !fake.afs.calls.includes('readFile'));
    assert.deepEqual([...await store.read('b/g.bin')], [4, 5, 6]);
    assert.equal(await store.stat('a/g.bin'), null);
});
