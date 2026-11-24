// Run with: node --test tests/storageIndexedDb.test.mjs
// The IndexedDB adapter on a fake IndexedDB (tests/storage/fakeIndexedDb.mjs). Not run in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { moveFile, ConflictError, StorageError, NotFoundError } from '../src/storage/contract.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { runConformance } from './storage/conformance.mjs';

const fresh = async (fake = createFakeIndexedDb(), options = {}) => {
    const s = createIndexedDbStore({ ...fake, ...options });
    await s.open({ create: true });
    return s;
};

runConformance('indexeddb store', () => fresh());

test('indexeddb: open without create finds nothing and does not create the database; create then reopen works', async () => {
    const fake = createFakeIndexedDb();
    const a = createIndexedDbStore(fake);
    assert.equal(await a.open({ create: false }), false);
    assert.deepEqual(await fake.indexedDB.databases(), []);
    assert.equal(await a.open({ create: true }), true);
    await a.write('x.bin', new Uint8Array([1]));
    a.close();
    const b = createIndexedDbStore(fake);
    assert.equal(await b.open({ create: false }), true);
    assert.deepEqual([...await b.read('x.bin')], [1]);
});

test('indexeddb: capabilities say what the adapter does, with no provider name', async () => {
    const s = await fresh();
    assert.deepEqual(s.capabilities, { rangeRead: true, conditionalWrite: true, cheapList: true, realFolders: false, move: true });
    assert.equal(typeof s.changesSince, 'undefined');
});

test('indexeddb: list is a key-range query on metadata and returns only the contract fields', async () => {
    const fake = createFakeIndexedDb();
    const s = await fresh(fake);
    for (const p of ['a/1.bin', 'a/2.bin', 'ab/3.bin', 'b/4.bin']) await s.write(p, new Uint8Array(10));
    assert.deepEqual((await s.list('a/')).map((e) => e.path).sort(), ['a/1.bin', 'a/2.bin']);
    assert.deepEqual((await s.list()).map((e) => e.path).sort(), ['a/1.bin', 'a/2.bin', 'ab/3.bin', 'b/4.bin']);
    for (const e of await s.list('b/')) assert.deepEqual(Object.keys(e).sort(), ['modifiedTime', 'path', 'size', 'version']);
});

test('indexeddb: a failed write rolls back both stores, so metadata and bytes never disagree', async () => {
    const fake = createFakeIndexedDb();
    const s = await fresh(fake);
    await s.write('keep.bin', new Uint8Array([1]));
    fake.indexedDB.failNextRequest();      // the first request of the next transaction (the existence check) fails
    await assert.rejects(() => s.write('new.bin', new Uint8Array([2])));
    assert.equal(await s.stat('new.bin'), null);
    // fail the second put: both puts are issued, the first request to run fails
    fake.indexedDB.failNextRequest(Object.assign(new Error('quota'), { name: 'QuotaExceededError' }));
    await assert.rejects(() => s.write('keep.bin', new Uint8Array([9, 9])), (err) => err instanceof StorageError && /not enough storage/.test(err.message));
    assert.deepEqual([...await s.read('keep.bin')], [1]);
    assert.equal((await s.stat('keep.bin')).size, 1);
});

test('indexeddb: two conditional writes racing on one version let exactly one win', async () => {
    const s = await fresh();
    const { version } = await s.write('r.bin', new Uint8Array([0]));
    const results = await Promise.allSettled([
        s.write('r.bin', new Uint8Array([1]), { ifVersion: version }),
        s.write('r.bin', new Uint8Array([2]), { ifVersion: version }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const lost = results.find((r) => r.status === 'rejected');
    assert.ok(lost.reason instanceof ConflictError);
    assert.equal(lost.reason.current, (await s.stat('r.bin')).version);
});

test('indexeddb: move is one rename: the version and time stay, the old path is gone, and a failure keeps the source', async () => {
    const fake = createFakeIndexedDb();
    const s = await fresh(fake);
    const { version } = await s.write('a/f.bin', new Uint8Array([1, 2, 3]));
    const before = await s.stat('a/f.bin');
    fake.indexedDB.failNextRequest();
    await assert.rejects(() => s.move('a/f.bin', 'b/f.bin'));
    assert.deepEqual([...await s.read('a/f.bin')], [1, 2, 3]);
    assert.equal(await s.stat('b/f.bin'), null);
    const moved = await moveFile(s, 'a/f.bin', 'b/f.bin', { ifVersion: version });
    assert.equal(moved.version, version);
    assert.equal((await s.stat('b/f.bin')).modifiedTime, before.modifiedTime);
    assert.equal(await s.stat('a/f.bin'), null);
    await assert.rejects(() => s.move('a/f.bin', 'c.bin'), NotFoundError);
});

test('indexeddb: names that differ only in case or unicode form conflict; a case-only rename of the same file is allowed', async () => {
    const s = await fresh();
    await s.write('Dir/Song.bin', new Uint8Array([1]));
    await assert.rejects(() => s.write('dir/song.bin', new Uint8Array([2])), ConflictError);
    await s.write('Café.bin', new Uint8Array([3]));
    await assert.rejects(() => s.write('Café.bin', new Uint8Array([4])), ConflictError, 'NFD twin of an NFC name');
    await s.move('Dir/Song.bin', 'Dir/song.bin');
    assert.deepEqual((await s.list('Dir/')).map((e) => e.path), ['Dir/song.bin']);
});

test('indexeddb: range reads cut the stored Blob, a Blob can be written, and nothing leaks from the caller buffer', async () => {
    const s = await fresh();
    const src = new Uint8Array([0, 1, 2, 3, 4, 5]);
    await s.write('b.bin', new Blob([src]));
    src[0] = 99;
    assert.deepEqual([...await s.read('b.bin', { range: { start: 1, end: 4 } })], [1, 2, 3]);
    const buf = new Uint8Array([7, 7]);
    await s.write('c.bin', buf);
    buf[0] = 0;
    assert.deepEqual([...await s.read('c.bin')], [7, 7]);
});

test('indexeddb: the fake refuses a request after the transaction has finished (guards the adapter from awaiting other things)', async () => {
    const fake = createFakeIndexedDb();
    const s = await fresh(fake);
    await s.write('t.bin', new Uint8Array([1]));
    // run() is internal; prove the fake models auto-commit by using a transaction by hand
    const db = await new Promise((res) => { const r = fake.indexedDB.open('majestictab_library_files', 1); r.onsuccess = () => res(r.result); });
    const tx = db.transaction(['meta'], 'readonly');
    const meta = tx.objectStore('meta');
    await new Promise((r) => setTimeout(r, 10));
    assert.throws(() => meta.get('t.bin'), /TransactionInactiveError/);
});
