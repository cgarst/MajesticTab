// Run with: node --test tests/onlineOnly.test.mjs
// Online-only for the folder library ("Keep all files on device" off): a sync brings down descriptions and the files of pinned songs and songs in
// setlists; the rest stays in the cloud, recorded only in the location's baseline. Above all: a file kept in the cloud only is never taken for a
// removal here, so no deletion ever reaches the cloud because of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { runTreeSync, emptyBaseline, CLOUD_ONLY, planTreeSync } from '../src/storage/treeSync.js';
import { keepRule, planEviction, applyEviction, fetchCloudOnly, CloudOnlyError } from '../src/storage/onlineOnly.js';
const KEEP_ALWAYS_BYTES = 64 << 10;   // a size the old small-file rule kept; any size can stay in the cloud now

const enc = new TextEncoder(), dec = new TextDecoder();
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };
const big = (c, n = KEEP_ALWAYS_BYTES + 1000) => { const b = new Uint8Array(n); b.fill(c.charCodeAt(0)); return b; };
const SONG = (extra = {}) => enc.encode(JSON.stringify({ format: 'majestictab_song', version: 1, tabs: {}, ...extra }));
const A = 'Band/Album/Alpha', B = 'Band/Album/Beta', C = 'Band/Album/Gamma';

async function cloud() {
    const r = await mem();
    for (const [p, b] of [[`${A}/song.json`, SONG()], [`${A}/alpha.wav`, big('a')], [`${A}/alpha.mp3`, big('A', 200000)], [`${A}/notes.txt`, enc.encode('small')], [`${A}/alpha.gp`, big('s')],
        [`${B}/song.json`, SONG({ pinned: true })], [`${B}/beta.mp3`, big('b')],
        [`${C}/song.json`, SONG()], [`${C}/gamma.m4a`, big('c')],
        ['_library/setlists/s1.json', enc.encode('{"format":"majestictab_setlist","version":1,"id":"s1","name":"Set","entries":[]}')]]) await r.write(p, b, { ifVersion: null });
    return r;
}
const paths = async (s) => (await s.list('')).map((e) => e.path).sort();
const deletions = (out) => out.plan.items.filter((i) => i.action === 'delete-remote');

async function setup() {
    const remote = await cloud(), local = await mem();
    let baseline = emptyBaseline();
    let roots = [B, C];   // Beta pinned, Gamma in a setlist
    const sync = async (o = {}) => {
        const out = await runTreeSync({ local, remote, baseline, confirmed: true, onlineOnly: o.keepAll ? null : keepRule({ keepRoots: roots }), ...o });
        if (out.status === 'done') baseline = out.baseline;
        return out;
    };
    const first = await sync();
    return { remote, local, sync, first, get baseline() { return baseline; }, set baseline(b) { baseline = b; }, setRoots: (r) => { roots = r; } };
}

test('a download under online-only: descriptions come down, pinned and setlist songs whole, the rest stays in the cloud, small files too', async () => {
    const t = await setup();
    assert.equal(t.first.status, 'done');
    assert.deepEqual(await paths(t.local), [`${A}/song.json`, `${B}/beta.mp3`, `${B}/song.json`, `${C}/gamma.m4a`, `${C}/song.json`, '_library/setlists/s1.json']);
    assert.equal(t.baseline.files[`${A}/alpha.wav`].l, CLOUD_ONLY);
    assert.equal(t.baseline.files[`${A}/alpha.mp3`].l, CLOUD_ONLY);
    assert.equal(t.first.report.counts.listed, 4, 'reported as listed, not received (two recordings, a large score and a small text file)');
    assert.equal(t.baseline.files[`${A}/notes.txt`].l, CLOUD_ONLY, 'no size rule: a small file stays in the cloud too');
    assert.equal(t.baseline.files[`${A}/alpha.gp`].l, CLOUD_ONLY, 'a large loose score too');
    assert.equal(deletions(t.first).length, 0);
    const again = await t.sync();
    assert.equal(again.plan.items.length, 0, 'a second sync does nothing: cloud-only files are here and unchanged');
});

test('a cloud-only file is never a removal here: not after many syncs, not when the listing hides it, not when the bytes are gone', async () => {
    const t = await setup();
    for (let i = 0; i < 3; i++) assert.equal(deletions(await t.sync()).length, 0);
    // a view listing that shows the cloud-only files (version CLOUD_ONLY) is not taken for bytes here
    const plan = planTreeSync({ local: [...(await t.local.list('')), { path: `${A}/alpha.wav`, size: 9, version: CLOUD_ONLY }], remote: await t.remote.list(''), baseline: t.baseline, onlineOnly: keepRule({ keepRoots: [B, C] }) });
    assert.equal(plan.items.length, 0);
    assert.equal((await t.remote.list('')).length, 10, 'the cloud keeps every file');
});

test('opening a cloud-only file brings it down; offline says so; the next sync is quiet', async () => {
    const t = await setup();
    const out = await fetchCloudOnly({ local: t.local, remote: t.remote, baseline: t.baseline, path: `${A}/alpha.wav` });
    assert.equal(out.bytes.length, KEEP_ALWAYS_BYTES + 1000);
    t.baseline = out.baseline;
    assert.ok((await paths(t.local)).includes(`${A}/alpha.wav`));
    assert.notEqual(t.baseline.files[`${A}/alpha.wav`].l, CLOUD_ONLY);
    const next = await t.sync();
    assert.equal(next.plan.items.length, 0);
    const offline = { stat: async () => { throw new Error('network down'); }, read: async () => { throw new Error('network down'); } };
    await assert.rejects(fetchCloudOnly({ local: t.local, remote: offline, baseline: t.baseline, path: `${A}/alpha.mp3` }), (e) => e instanceof CloudOnlyError && e.offline && /Connect to the internet/.test(e.message));
    assert.ok(!(await paths(t.local)).includes(`${A}/alpha.mp3`), 'nothing half-written');
});

test('Remove local copies: only files in the cloud at the same version, never pinned or setlist songs; the sync after removes nothing in the cloud', async () => {
    const t = await setup();
    t.baseline = (await fetchCloudOnly({ local: t.local, remote: t.remote, baseline: t.baseline, path: `${A}/alpha.wav` })).baseline;
    // a file changed here since the last sync is not removed (its bytes are not in the cloud yet)
    await t.local.write(`${A}/local-edit.mp3`, big('e'), { ifVersion: null });
    const items = planEviction({ local: await t.local.list(''), remote: await t.remote.list(''), baseline: t.baseline, onlineOnly: keepRule({ keepRoots: [B, C] }) });
    assert.deepEqual(items.map((i) => i.path), [`${A}/alpha.wav`], 'not Beta (pinned), not Gamma (setlist), not small files, not a file the cloud does not have');
    const ev = await applyEviction(t.local, t.baseline, items);
    t.baseline = ev.baseline;
    assert.deepEqual(ev.removed, [`${A}/alpha.wav`]);
    assert.ok(!(await paths(t.local)).includes(`${A}/alpha.wav`));
    const next = await t.sync();
    assert.equal(deletions(next).length, 0, 'no deletion in the cloud, ever');
    assert.ok((await paths(t.remote)).includes(`${A}/alpha.wav`));
    assert.ok((await paths(t.remote)).includes(`${A}/local-edit.mp3`), 'the local edit is sent up as usual');
});

test('a cloud change to a cloud-only file stays in the cloud; a removal in the cloud only forgets it here', async () => {
    const t = await setup();
    const st = await t.remote.stat(`${A}/alpha.wav`);
    await t.remote.write(`${A}/alpha.wav`, big('z'), { ifVersion: st.version });
    const a = await t.sync();
    assert.ok(!(await paths(t.local)).includes(`${A}/alpha.wav`), 'not downloaded');
    assert.equal(t.baseline.files[`${A}/alpha.wav`].l, CLOUD_ONLY);
    assert.equal(t.baseline.files[`${A}/alpha.wav`].r, (await t.remote.stat(`${A}/alpha.wav`)).version);
    assert.equal(deletions(a).length, 0);
    await t.remote.delete(`${A}/alpha.mp3`);
    const b = await t.sync();
    assert.equal(t.baseline.files[`${A}/alpha.mp3`], undefined, 'forgotten');
    assert.equal(deletions(b).length, 0);
});

test('pinning a cloud-only song brings its files down at the next sync; unpinning removes nothing by itself', async () => {
    const t = await setup();
    t.setRoots([A, B, C]);
    const pinned = await t.sync();
    assert.ok((await paths(t.local)).includes(`${A}/alpha.wav`) && (await paths(t.local)).includes(`${A}/alpha.mp3`));
    assert.ok(pinned.plan.items.some((i) => i.change === 'kept'));
    t.setRoots([B, C]);
    const after = await t.sync();
    assert.equal(after.plan.items.length, 0, 'unpinned: nothing removed automatically');
    assert.ok((await paths(t.local)).includes(`${A}/alpha.wav`));
    const items = planEviction({ local: await t.local.list(''), remote: await t.remote.list(''), baseline: t.baseline, onlineOnly: keepRule({ keepRoots: [B, C] }) });
    assert.deepEqual(items.map((i) => i.path).sort(), [`${A}/alpha.gp`, `${A}/alpha.mp3`, `${A}/alpha.wav`, `${A}/notes.txt`], 'now eligible for removal');
});

test('turning "Keep all files on device" on brings every cloud-only file down', async () => {
    const t = await setup();
    await t.sync({ keepAll: true });
    assert.ok((await paths(t.local)).includes(`${A}/alpha.mp3`));
    assert.equal(Object.values(t.baseline.files).some((b) => b.l === CLOUD_ONLY), false);
});

test('a lost baseline loses the marks, and then the next sync only downloads: still no deletion in the cloud', async () => {
    const t = await setup();
    t.baseline = emptyBaseline();
    const out = await t.sync();
    assert.equal(deletions(out).length, 0);
    assert.equal((await t.remote.list('')).length, 10);
});

test('recordings, packs, loose scores and book PDFs can stay in the cloud; descriptions and other files always come down', async () => {
    const rule = keepRule({ keepRoots: [] });
    for (const p of ['A/B/C/song.json', 'A/B/Books/Book/book.json', 'A/B/C/stems.json', 'A/B/C/notes.doc']) assert.equal(rule.keep(p, 10e6), true, p);
    for (const p of ['A/B/C/x.mp3', 'A/B/C/x.m4a', 'A/B/C/x.wav', 'A/B/C/video.mp4', 'A/B/C/x.mpak', 'A/B/C/x.gp', 'A/B/C/x.gp5', 'A/B/C/x.pdf', 'A/B/C/x.txt', 'A/B/Books/Book/book.pdf']) assert.equal(rule.keep(p, 10e6), false, p);
    assert.equal(rule.keep('A/B/C/tiny.mp3', 100), false, 'no size rule: a small file can stay in the cloud too');
    assert.equal(keepRule({ keepRoots: ['A/B/C'] }).keep('A/B/Books/Book/book.pdf', 10e6), true, 'a book of a kept song\'s album stays');
});
