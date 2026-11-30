// Run with: node --test tests/cloudCopy.test.mjs
// Copy in the cloud (the cloud hand-over, step 3): when the converted tree goes up to a location that still holds the old layout, a file whose
// bytes are already there (a blobs/<sha256>.bin, or a file a pack manifest lists with its sha256) is copied on the service's side instead of
// uploaded; a failed or mismatched copy falls back to an upload; a small sync never reads the manifests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { buildCopySources, COPY_PLAN_MIN_BYTES } from '../src/storage/cloudCopy.js';
import { runTreeSync, emptyBaseline } from '../src/storage/treeSync.js';
import { sha256 } from '../src/mpak/core/index.js';

const enc = new TextEncoder();
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const bytesOf = (c, n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + c.charCodeAt(0)) % 251; return b; };
const BIG = COPY_PLAN_MIN_BYTES + 1024;   // one file is enough to make a sync worth indexing

/** The old layout: one pack in directory form with an audio file, and one older blob. */
async function oldLayout(remote, { audio, blob }) {
    await remote.write('packs/pk1/audio/take.mp3', audio);
    await remote.write('packs/pk1/score/song.gp', enc.encode('score'));
    const manifest = { format: 'mpak', version: 1, id: 'pk1', song: { title: 'Song' }, scores: [{ id: 'gp', path: 'score/song.gp', format: 'gp', sha256: await sha256(enc.encode('score')), size: 5 }],
        recordings: [{ id: 'original', role: 'original', sources: [{ type: 'file', path: 'audio/take.mp3', sha256: await sha256(audio), size: audio.length }] }] };
    await remote.write('packs/pk1/manifest.json', enc.encode(JSON.stringify(manifest)));
    if (blob) await remote.write(`blobs/${await sha256(blob)}.bin`, blob);
}

/** A remote that records which calls touched what. */
function spy(remote) {
    const calls = [];
    return Object.assign(Object.create(remote), {
        calls,
        list: (p) => { calls.push(['list', p]); return remote.list(p); },
        read: (p, o) => { calls.push(['read', p]); return remote.read(p, o); },
        write: (p, b, o) => { calls.push(['write', p]); return remote.write(p, b, o); },
        copy: (f, t, o) => { calls.push(['copy', f, t]); return remote.copy(f, t, o); },
    });
}

test('the index: blobs by their name, pack files by their manifest\'s sha256 when the listing has them at that size', async () => {
    const remote = await mem();
    const audio = bytesOf('a', 3000), blob = bytesOf('b', 500);
    await oldLayout(remote, { audio, blob });
    await remote.write('packs/pk2/manifest.json', enc.encode(JSON.stringify({ format: 'mpak', version: 1, id: 'pk2', scores: [], recordings: [{ id: 'o', sources: [{ type: 'file', path: 'audio/x.mp3', sha256: 'f'.repeat(64), size: 99 }] }] })));
    await remote.write('packs/pk2/audio/x.mp3', bytesOf('x', 10));   // listed at another size than the manifest says: not a source
    const idx = await buildCopySources(remote);
    assert.deepEqual(idx.get(await sha256(audio)), { path: 'packs/pk1/audio/take.mp3', size: 3000 });
    assert.equal(idx.get(await sha256(blob)).path, `blobs/${await sha256(blob)}.bin`);
    assert.equal(idx.has('f'.repeat(64)), false);
});

test('the first upload of a converted library copies what the old layout holds, and uploads the rest; the report says which', async () => {
    const audio = bytesOf('a', BIG);
    const raw = await mem();
    await oldLayout(raw, { audio });
    const remote = spy(raw);
    const local = await mem();
    await local.write('Band/Album/Song/take.mp3', audio);                // the same bytes as the pack's audio: copied
    await local.write('Band/Album/Song/new.mp3', bytesOf('n', 300000));  // not in the old layout: uploaded
    await local.write('Band/Album/Song/song.json', enc.encode('{"format":"majestictab_song","version":1,"tabs":{}}'));
    const out = await runTreeSync({ local, remote, baseline: emptyBaseline(), confirmed: true });
    assert.equal(out.status, 'done');
    assert.ok(remote.calls.some((c) => c[0] === 'copy' && c[1] === 'packs/pk1/audio/take.mp3' && c[2] === 'Band/Album/Song/take.mp3'));
    assert.ok(!remote.calls.some((c) => c[0] === 'write' && c[1] === 'Band/Album/Song/take.mp3'), 'not uploaded');
    assert.ok(remote.calls.some((c) => c[0] === 'write' && c[1] === 'Band/Album/Song/new.mp3'), 'the rest is uploaded');
    assert.deepEqual([...await raw.read('Band/Album/Song/take.mp3')].slice(0, 8), [...audio].slice(0, 8));
    assert.equal((await raw.stat('Band/Album/Song/take.mp3')).size, BIG);
    const e = out.report.entries.find((x) => x.path === 'Band/Album/Song/take.mp3');
    assert.equal(e.copied, 'packs/pk1/audio/take.mp3');
    assert.match(e.reason, /copied in the cloud/);
    assert.equal(out.report.counts.copied, 1);
    assert.equal(out.baseline.files['Band/Album/Song/take.mp3'].r, (await raw.stat('Band/Album/Song/take.mp3')).version, 'the baseline knows the copy');
    const again = await runTreeSync({ local, remote, baseline: out.baseline, confirmed: true });
    assert.equal(again.plan.items.length, 0, 'the next sync is quiet');
});

test('a copy that fails, or leaves other bytes, falls back to an upload of the right bytes', async () => {
    for (const mode of ['throws', 'wrong-bytes']) {
        const audio = bytesOf('a', BIG);
        const raw = await mem();
        await oldLayout(raw, { audio });
        const remote = Object.assign(Object.create(raw), {
            copy: async (from, to, o) => {
                if (mode === 'throws') throw new Error('copy not allowed here');
                await raw.write(to, bytesOf('z', 10), o);   // a broken service: something else at the destination
                return { version: (await raw.stat(to)).version, size: 10 };
            },
        });
        const local = await mem();
        await local.write('Band/Album/Song/take.mp3', audio);
        const out = await runTreeSync({ local, remote, baseline: emptyBaseline(), confirmed: true });
        assert.equal(out.status, 'done', mode);
        assert.equal(out.report.counts.failed, 0, mode);
        assert.equal((await raw.stat('Band/Album/Song/take.mp3')).size, BIG, `${mode}: the right bytes, uploaded`);
        assert.equal(await sha256(await raw.read('Band/Album/Song/take.mp3')), await sha256(audio));
        assert.equal(out.report.entries.find((x) => x.path === 'Band/Album/Song/take.mp3').copied, undefined, `${mode}: reported as uploaded`);
    }
});

test('a small sync never reads the old layout\'s manifests, and a store without copy just uploads', async () => {
    const raw = await mem();
    await oldLayout(raw, { audio: bytesOf('a', 400000) });
    const remote = spy(raw);
    const local = await mem();
    await local.write('Band/Album/Song/take.mp3', bytesOf('a', 400000));
    await runTreeSync({ local, remote, baseline: emptyBaseline(), confirmed: true });
    assert.ok(!remote.calls.some((c) => c[0] === 'list' && c[1] === 'packs/'), 'no index for a small sync');
    assert.ok(remote.calls.some((c) => c[0] === 'write' && c[1] === 'Band/Album/Song/take.mp3'));
    const plain = createMemoryStore({ capabilities: { copy: false } }); await plain.open({ create: true });
    assert.equal(typeof plain.copy, 'undefined');
    const big = await mem(); await big.write('X/Y/Z/a.mp3', bytesOf('a', BIG));
    const res = await runTreeSync({ local: big, remote: plain, baseline: emptyBaseline(), confirmed: true });
    assert.equal(res.report.counts.sent, 1);
});

test('tree sync never touches the old layout\'s store.json or profile.json in the same location (found in the two-device run)', async () => {
    const remote = await mem(), local = await mem();
    await remote.write('store.json', enc.encode('{"format":"majestictab_store"}'));
    await remote.write('profile.json', enc.encode('{"format":"old profile"}'));
    await local.write('profile.json', enc.encode('{"format":"converted profile"}'));
    await local.write('Band/Album/Song/song.json', enc.encode('{"format":"majestictab_song","version":1,"tabs":{}}'));
    const out = await runTreeSync({ local, remote, baseline: emptyBaseline(), confirmed: true });
    assert.equal(out.report.counts.failed, 0);
    assert.deepEqual(out.plan.items.map((i) => i.path), ['Band/Album/Song/song.json']);
    assert.equal(await local.stat('store.json'), null, 'the old layout\'s store.json is not taken into the song tree');
    assert.equal(new TextDecoder().decode(await remote.read('profile.json')), '{"format":"old profile"}', 'the old layout\'s profile.json is left as it is');
});
