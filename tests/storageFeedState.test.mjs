// The device-side feed state: one snapshot and one opaque token per location, kept apart from the store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { createFeedStateStore, detectChangesForLocation, FEED_STATE_KEY_PREFIX } from '../src/storage/feedState.js';
import { readFileSync } from 'node:fs';

const fakeStorage = () => { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
const open = async (opts) => { const s = createMemoryStore(opts); await s.open({ create: true }); return s; };
const b = (...n) => new Uint8Array(n);

test('state is kept per location, survives a new store object, and bad data reads as none', () => {
    const storage = fakeStorage();
    const a = createFeedStateStore(storage);
    a.set('drive:one', { files: { x: '1' }, token: 't1' });
    a.set('dav:two/with space', { files: {}, token: null });
    assert.deepEqual(createFeedStateStore(storage).get('drive:one'), { files: { x: '1' }, token: 't1' });
    assert.equal(a.get('nowhere'), null);
    storage.setItem(a.key('bad'), '{not json');
    assert.equal(a.get('bad'), null);
    storage.setItem(a.key('bad2'), '"text"');
    assert.equal(a.get('bad2'), null);
    a.clear('drive:one');
    assert.equal(a.get('drive:one'), null);
    assert.ok([...storage.m.keys()].every((k) => k.startsWith(FEED_STATE_KEY_PREFIX)));
});

test('a throwing storage never throws out of the store', () => {
    const boom = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); }, removeItem() { throw new Error('x'); } };
    const s = createFeedStateStore(boom);
    assert.equal(s.get('a'), null);
    s.set('a', { files: {} }); s.clear('a');
});

for (const feed of [true, false]) {
    test(`detectChangesForLocation (${feed ? 'with' : 'without'} a feed) saves the state only on commit`, async () => {
        const store = await open({ capabilities: { changeFeed: feed } });
        const states = createFeedStateStore(fakeStorage());
        await store.write('p/a.bin', b(1));
        const first = await detectChangesForLocation(store, 'loc', states);
        assert.deepEqual(first.changes.map((c) => c.path), ['p/a.bin']);
        assert.equal(states.get('loc'), null, 'nothing saved before the changes were acted on');
        first.commit();
        assert.equal(states.get('loc').files['p/a.bin'] != null, true);
        assert.equal(typeof states.get('loc').token, feed ? 'string' : 'object');

        await store.write('p/b.bin', b(2));
        const second = await detectChangesForLocation(store, 'loc', states);
        assert.deepEqual(second.changes.map((c) => c.path), ['p/b.bin']);
        assert.equal(second.full, !feed);
        second.commit();
        const third = await detectChangesForLocation(store, 'loc', states);
        assert.deepEqual(third.changes, []);
        assert.equal(await store.exists?.('nothing-written') ?? false, false);
    });
}

test('the token key is not a backed-up setting and nothing is written to the store', async () => {
    const backup = readFileSync(new URL('../src/backupRestore.js', import.meta.url), 'utf8');
    assert.equal(backup.includes('majestictab_feed_state'), false);
    const store = await open({ capabilities: { changeFeed: true } });
    const before = (await store.list('')).length;
    const r = await detectChangesForLocation(store, 'loc', createFeedStateStore(fakeStorage()));
    r.commit();
    assert.equal((await store.list('')).length, before);
});
