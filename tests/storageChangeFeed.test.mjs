// The engine side of the change feed: detectChanges uses the feed when the store has one and a full listing otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { detectChanges, diffListing } from '../src/storage/changeFeed.js';

const b = (...n) => new Uint8Array(n);
const paths = (r) => Object.fromEntries(r.changes.map((c) => [c.path, c.kind]));
const open = async (opts) => { const s = createMemoryStore(opts); await s.open({ create: true }); return s; };

test('diffListing finds new, changed and removed paths', () => {
    const changes = diffListing([{ path: 'a', version: '2' }, { path: 'b', version: '1' }, { path: 'c', version: '1' }], { a: '1', b: '1', d: '1' });
    assert.deepEqual(Object.fromEntries(changes.map((c) => [c.path, c.kind])), { a: 'changed', c: 'changed', d: 'removed' });
});

for (const feed of [true, false]) {
    test(`detectChanges (${feed ? 'with' : 'without'} a feed): first look, then only what moved`, async () => {
        const s = await open({ capabilities: { changeFeed: feed } });
        await s.write('x/one.bin', b(1));
        await s.write('x/two.bin', b(2));
        const first = await detectChanges(s, null);
        assert.equal(first.full, true);
        assert.deepEqual(paths(first), { 'x/one.bin': 'changed', 'x/two.bin': 'changed' });
        let state = first.commit();

        const quiet = await detectChanges(s, state);
        assert.deepEqual(quiet.changes, []);
        assert.equal(quiet.full, !feed, 'a quiet store costs a listing only without a feed');
        state = quiet.commit();

        await s.write('x/one.bin', b(9));
        await s.write('y/new.bin', b(3));
        await s.delete('x/two.bin');
        const next = await detectChanges(s, state);
        assert.deepEqual(paths(next), { 'x/one.bin': 'changed', 'y/new.bin': 'changed', 'x/two.bin': 'removed' });
    });
}

test('an uncommitted result is seen again, so an interrupted sync loses nothing', async () => {
    const s = await open();
    const state = (await detectChanges(s, null)).commit();
    await s.write('a.bin', b(1));
    assert.deepEqual(paths(await detectChanges(s, state)), { 'a.bin': 'changed' });
    assert.deepEqual(paths(await detectChanges(s, state)), { 'a.bin': 'changed' });
});

test('an expired token falls back to a full listing diffed against the baseline', async () => {
    const s = await open();
    await s.write('a.bin', b(1));
    const state = (await detectChanges(s, null)).commit();
    await s.write('b.bin', b(2));
    await s.delete('a.bin');
    s.expireFeed();
    const r = await detectChanges(s, state);
    assert.equal(r.full, true);
    assert.deepEqual(paths(r), { 'b.bin': 'changed', 'a.bin': 'removed' });
    assert.deepEqual((await detectChanges(s, r.commit())).changes, []);
});

test('a feed that throws is treated as unknown', async () => {
    const s = await open();
    await s.write('a.bin', b(1));
    const state = (await detectChanges(s, null)).commit();
    await s.write('b.bin', b(1));
    s.failNext('changesSince', new Error('503'));
    const r = await detectChanges(s, state);
    assert.equal(r.full, true);
    assert.deepEqual(paths(r), { 'b.bin': 'changed' });
});

test('a write that is undone before we look reports nothing for an unchanged version, and removal of an unseen path is ignored', async () => {
    const s = await open();
    const state = (await detectChanges(s, null)).commit();
    await s.write('t.bin', b(1));
    await s.delete('t.bin');
    assert.deepEqual((await detectChanges(s, state)).changes, []);
});

test('a prefix limits the answer and keeps the snapshot outside it', async () => {
    const s = await open({ capabilities: { changeFeed: false } });
    await s.write('packs/a.bin', b(1));
    await s.write('other/o.bin', b(1));
    const state = (await detectChanges(s, null)).commit();
    await s.write('packs/c.bin', b(1));
    await s.write('other/p.bin', b(1));
    const r = await detectChanges(s, state, { prefix: 'packs/' });
    assert.deepEqual(paths(r), { 'packs/c.bin': 'changed' });
    assert.ok('other/o.bin' in r.commit().files);
});
