// Run with: node --test tests/storageTreeBackup.test.mjs
// Wiring step 6, backup and restore of the folder library tree, against memoryStore only (nothing real, nothing in a browser).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { writeBackup, openBackup, blobSource, BACKUP_VERSION, BACKUP_TREE_VERSION } from '../src/storage/mtbackup.js';
import { toLibraryDoc, toProfileDoc } from '../src/storage/libraryDocs.js';
import { collectTree, restoreTree, treeSkipReason } from '../src/storage/treeBackup.js';
import { saveSetlist, recordOpen, pin, recordPath, deviceFileStem } from '../src/storage/libraryRecords.js';
import { recordDeletion } from '../src/storage/libraryTombstones.js';

const enc = new TextEncoder();
const H = 'a'.repeat(64);
const put = (store, path, text) => store.write(path, typeof text === 'string' ? enc.encode(text) : text);
const text = async (store, path) => new TextDecoder().decode(await store.read(path));
const libraryDoc = () => toLibraryDoc({ collections: [], songs: [], recents: [], setlists: [] });

async function sourceLibrary() {
    const s = createMemoryStore(); await s.open({ create: true });
    await put(s, 'Band/Album/One/song.json', '{"format":"majestictab_song","version":1}');
    await put(s, 'Band/Album/One/one.gp5', new Uint8Array([1, 2, 3, 4]));
    await put(s, 'Band/Album/One/audio.flac', new Uint8Array(5000).map((_, i) => i % 251));
    await put(s, 'Band/Album/One/sync/r1.json', '{"version":1}');
    await put(s, 'Band/Album/.DS_Store', 'x');
    await put(s, 'soundfonts/a.sf2', 'font');
    await put(s, 'library.json', '{}');
    await saveSetlist(s, 'set1', (d) => { d.name = 'Friday'; d.entries.push({ id: 'e1', path: 'Band/Album/One', sha256: H }); });
    await pin(s, { kind: 'artist', name: 'Band' });
    await recordDeletion(s, 'Band/Album/Gone');
    await recordOpen(s, 'mine', { path: 'Band/Album/One', sha256: H });
    await recordOpen(s, 'other', { path: 'Band/Album/One', sha256: H });
    return s;
}

test('collectTree takes the song tree and _library, this device\'s recents only, and no system, legacy or other-device files', async () => {
    const s = await sourceLibrary();
    const { files, skipped } = await collectTree(s, { device: 'mine' });
    const paths = files.map((f) => f.path);
    assert.ok(paths.includes('Band/Album/One/song.json') && paths.includes('Band/Album/One/audio.flac') && paths.includes('Band/Album/One/sync/r1.json'));
    assert.ok(paths.includes(recordPath('recents', deviceFileStem('mine'))));
    assert.ok(!paths.includes(recordPath('recents', deviceFileStem('other'))));
    assert.ok(paths.some((p) => p.startsWith('_library/setlists/')) && paths.some((p) => p.startsWith('_library/pins/')) && paths.some((p) => p.startsWith('_library/tombstones/')));
    assert.ok(!paths.some((p) => p.includes('.DS_Store') || p.startsWith('soundfonts/') || p === 'library.json'));
    assert.deepEqual(skipped.map((x) => x.reason).sort(), ["a system file", "another device's recents", 'not part of the song tree', 'not part of the song tree'].sort());
    const flac = files.find((f) => f.path.endsWith('audio.flac'));
    assert.equal(flac.size, 5000); assert.equal(flac.sha256.length, 64);
});

test('with no device name no recents file is taken', async () => {
    const s = await sourceLibrary();
    const { files } = await collectTree(s, {});
    assert.ok(!files.some((f) => f.path.startsWith('_library/recents/')));
});

test('a file that cannot be read is skipped with its reason and the rest is still collected', async () => {
    const s = await sourceLibrary();
    s.failNext('read', new Error('disk error'), 'Band/Album/One/one.gp5');
    const { files, skipped } = await collectTree(s, { device: 'mine' });
    assert.ok(skipped.some((x) => x.path === 'Band/Album/One/one.gp5' && x.reason === 'disk error'));
    assert.ok(files.some((f) => f.path === 'Band/Album/One/song.json'));
});

test('a backup with a tree is version 4 and lists the files; one without a tree is exactly as before (version 3, no tree keys)', async () => {
    const s = await sourceLibrary();
    const tree = await collectTree(s, { device: 'mine' });
    const withTree = await openBackup(blobSource(await writeBackup({ libraryDoc: libraryDoc(), profileDoc: toProfileDoc({}), tree: { device: 'mine', files: tree.files }, now: 1700000000000 })));
    assert.equal(withTree.header.version, BACKUP_TREE_VERSION);
    assert.equal(withTree.header.treeDevice, 'mine');
    assert.equal(withTree.header.summary.treeFiles, tree.files.length);
    assert.equal(withTree.tree.length, tree.files.length);
    assert.deepEqual(withTree.missing, []);
    const flac = withTree.tree.find((e) => e.path.endsWith('audio.flac'));
    assert.equal((await withTree.readTree(flac)).length, 5000);

    const plain = await openBackup(blobSource(await writeBackup({ libraryDoc: libraryDoc(), profileDoc: toProfileDoc({}), now: 1700000000000 })));
    assert.equal(plain.header.version, BACKUP_VERSION);
    assert.ok(!('tree' in plain.header) && !('treeDevice' in plain.header) && !('treeFiles' in plain.header.summary));
    assert.deepEqual(plain.tree, []);
});

test('an old backup (no tree) and a damaged tree are read: a tree entry the archive lacks is listed as missing', async () => {
    const { zipParts, concatParts } = await import('../src/mpak/core/index.js');
    const header = { format: 'majestictab_backup', version: 4, library: libraryDoc(), profile: toProfileDoc({}), tree: [{ path: 'A/B/C/x.txt', archive: 'tree/A/B/C/x.txt', size: 1, sha256: H }], packs: [], soundFonts: [], classtab: [] };
    const bytes = await concatParts((await zipParts([{ name: 'backup.json', data: enc.encode(JSON.stringify(header)) }])).parts);
    const b = await openBackup(blobSource(new Blob([bytes])));
    assert.deepEqual(b.missing, ['tree/A/B/C/x.txt']);
    assert.deepEqual(b.tree, []);
});

test('restore into an empty store is create-only and verified: every file comes back byte for byte', async () => {
    const s = await sourceLibrary();
    const tree = await collectTree(s, { device: 'mine' });
    const b = await openBackup(blobSource(await writeBackup({ libraryDoc: libraryDoc(), profileDoc: toProfileDoc({}), tree: { device: 'mine', files: tree.files } })));
    const target = createMemoryStore(); await target.open({ create: true });
    const out = await restoreTree(target, b.tree, (e) => b.readTree(e));
    assert.equal(out.counts.failed, 0); assert.equal(out.counts.added, tree.files.length);
    for (const f of tree.files) assert.deepEqual(await target.read(f.path), await s.read(f.path), f.path);
    // song.json and _library go after the files they describe
    const order = out.entries.map((e) => e.path);
    assert.ok(order.indexOf('Band/Album/One/one.gp5') < order.indexOf('Band/Album/One/song.json'));
    assert.ok(order.findIndex((p) => p.startsWith('_library/')) > order.indexOf('Band/Album/One/song.json'));
});

test('a streaming restore (chunks) comes back byte for byte without a whole read of the backup entries, and a damaged entry is removed again', async () => {
    const s = await sourceLibrary();
    const tree = await collectTree(s, { device: 'mine' });
    const b = await openBackup(blobSource(await writeBackup({ libraryDoc: libraryDoc(), profileDoc: toProfileDoc({}), tree: { device: 'mine', files: tree.files } })));
    const target = createMemoryStore(); await target.open({ create: true });
    const out = await restoreTree(target, b.tree, () => { throw new Error('must not read whole'); }, { chunks: (e) => b.chunks(e) });
    assert.equal(out.counts.failed, 0); assert.equal(out.counts.added, tree.files.length);
    for (const f of tree.files) assert.deepEqual(await target.read(f.path), await s.read(f.path), f.path);
    const again = await restoreTree(target, b.tree, () => { throw new Error('must not read whole'); }, { chunks: (e) => b.chunks(e) });
    assert.equal(again.counts.unchanged, tree.files.length);
    // an entry whose bytes do not match its recorded hash: the copy is removed and reported
    const other = createMemoryStore(); await other.open({ create: true });
    const bad = b.tree.map((e) => (e.path.endsWith('one.gp5') ? { ...e, sha256: 'f'.repeat(64) } : e));
    const res = await restoreTree(other, bad, null, { chunks: (e) => b.chunks(e) });
    assert.equal(res.entries.find((e) => e.path.endsWith('one.gp5')).change, 'failed');
    assert.equal(await other.stat('Band/Album/One/one.gp5'), null);
});

test('restore never replaces: an equal file is unchanged, a different one is kept and reported, a case twin is skipped', async () => {
    const s = await sourceLibrary();
    const tree = await collectTree(s, { device: 'mine' });
    const target = createMemoryStore(); await target.open({ create: true });
    await put(target, 'Band/Album/One/one.gp5', new Uint8Array([1, 2, 3, 4]));          // equal
    await put(target, 'Band/Album/One/song.json', '{"mine":"edited here"}');            // different
    await put(target, 'band/album/one/audio.flac', 'case twin');                        // same name apart from case
    const out = await restoreTree(target, tree.files, async (e) => (await s.read(e.path)));
    const by = Object.fromEntries(out.entries.map((e) => [e.path, e]));
    assert.equal(by['Band/Album/One/one.gp5'].change, 'unchanged');
    assert.equal(by['Band/Album/One/song.json'].change, 'kept');
    assert.match(by['Band/Album/One/song.json'].reason, /not replaced/);
    assert.equal(by['Band/Album/One/audio.flac'].change, 'skipped');
    assert.equal(await text(target, 'Band/Album/One/song.json'), '{"mine":"edited here"}');
    assert.equal(await text(target, 'band/album/one/audio.flac'), 'case twin');
});

test('a dry run plans without reading the backup or writing', async () => {
    const s = await sourceLibrary();
    const tree = await collectTree(s, { device: 'mine' });
    const target = createMemoryStore(); await target.open({ create: true });
    const out = await restoreTree(target, tree.files, () => { throw new Error('must not read'); }, { dryRun: true });
    assert.equal(out.counts.added, tree.files.length);
    assert.equal((await target.list('')).length, 0);
});

test('a damaged file in the backup is refused and nothing is written for it; the rest restores', async () => {
    const s = await sourceLibrary();
    const tree = await collectTree(s, { device: 'mine' });
    const target = createMemoryStore(); await target.open({ create: true });
    const out = await restoreTree(target, tree.files, async (e) => (e.path.endsWith('one.gp5') ? new Uint8Array([9, 9, 9, 9]) : s.read(e.path)));
    const bad = out.entries.find((e) => e.path.endsWith('one.gp5'));
    assert.equal(bad.change, 'failed'); assert.match(bad.reason, /damaged/);
    assert.equal(await target.stat('Band/Album/One/one.gp5'), null);
    assert.equal(out.counts.failed, 1);
});

test('a write that does not verify is removed again (a store that stores wrong bytes)', async () => {
    const s = await sourceLibrary();
    const tree = await collectTree(s, { device: 'mine' });
    const target = createMemoryStore(); await target.open({ create: true });
    const realWrite = target.write.bind(target);
    target.write = (path, bytes, o) => realWrite(path, path.endsWith('one.gp5') ? new Uint8Array([0, 0, 0, 0]) : bytes, o);
    const out = await restoreTree(target, tree.files, (e) => s.read(e.path));
    const bad = out.entries.find((e) => e.path.endsWith('one.gp5'));
    assert.equal(bad.change, 'failed'); assert.match(bad.reason, /could not be verified/);
    assert.equal(await target.stat('Band/Album/One/one.gp5'), null);
});

test('a file that appears while restoring is kept, not overwritten (ifVersion null)', async () => {
    const s = await sourceLibrary();
    const tree = await collectTree(s, { device: 'mine' });
    const target = createMemoryStore(); await target.open({ create: true });
    const out = await restoreTree(target, tree.files, async (e) => { if (e.path.endsWith('one.gp5')) await put(target, e.path, 'someone else'); return s.read(e.path); });
    assert.equal(out.entries.find((e) => e.path.endsWith('one.gp5')).change, 'kept');
    assert.equal(await text(target, 'Band/Album/One/one.gp5'), 'someone else');
});

test('a path that is unsafe or system-owned is skipped on restore (never written outside the tree)', async () => {
    const target = createMemoryStore(); await target.open({ create: true });
    const entries = [{ path: '../evil.txt', size: 1, sha256: H }, { path: 'a//b', size: 1, sha256: H }, { path: 'packs/x/manifest.json', size: 1, sha256: H }, { path: 'A/.DS_Store', size: 1, sha256: H }];
    const out = await restoreTree(target, entries, () => { throw new Error('must not read'); });
    assert.deepEqual(out.entries.map((e) => e.change), ['skipped', 'skipped', 'skipped', 'skipped']);
    assert.equal((await target.list('')).length, 0);
});

test('treeSkipReason names why a path is left out', () => {
    assert.equal(treeSkipReason('A/B/C/song.json'), null);
    assert.equal(treeSkipReason('_library/setlists/x.json'), null);
    assert.equal(treeSkipReason('_library/recents/d.json'), "another device's recents");
    assert.equal(treeSkipReason('_library/recents/d.json', { ownRecents: '_library/recents/d.json' }), null);
});

test('the folder-library flag key is not in the backup settings (source pattern)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/backupRestore.js', import.meta.url), 'utf8');
    const list = src.slice(src.indexOf('const BACKUP_SETTINGS_KEYS'), src.indexOf('];', src.indexOf('const BACKUP_SETTINGS_KEYS')));
    assert.ok(!list.includes('majestictab_folder_library'));
    assert.ok(!list.includes('majestictab_library_device_id'));
});

// ---- the folder library entry points and the app hooks ----
import { readFileSync } from 'node:fs';
import { createFolderLibrary, FOLDER_LIBRARY_FLAG_KEY } from '../src/folderLibrary.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { noLibrary } from './noLibrary.mjs';   // a device that keeps no library: the folder library is off
const flag = (on) => ({ getItem: (k) => (k === FOLDER_LIBRARY_FLAG_KEY && on ? '1' : null) });
const noPack = async () => { throw new Error('no pack'); };

test('folderLibrary.backupTree and restoreTree: null with the flag off (nothing opened), real with the flag on', async () => {
    await noLibrary(async () => {   // a device that keeps no library
        const off = createFolderLibrary({ storage: flag(false), ...createFakeIndexedDb(), readPack: noPack, deviceId: 'd1' });
        assert.equal(await off.backupTree(), null);
        assert.equal(await off.restoreTree([], async () => null), null);
    });

    const a = createFolderLibrary({ storage: flag(true), ...createFakeIndexedDb(), readPack: noPack, deviceId: 'd1' });
    await a.recordOpen('Band/Album/One', H);
    await a.saveSetlist('s1', (d) => { d.name = 'Set'; });
    const got = await a.backupTree();
    assert.equal(got.device, 'd1');
    assert.ok(got.files.some((f) => f.path.startsWith('_library/recents/')) && got.files.some((f) => f.path.startsWith('_library/setlists/')));

    const b = createFolderLibrary({ storage: flag(true), ...createFakeIndexedDb(), readPack: noPack, deviceId: 'd2' });
    const out = await b.restoreTree(got.files.map(({ data, ...e }) => e), async (e) => got.files.find((f) => f.path === e.path).data);
    assert.equal(out.counts.added, got.files.length);
    assert.deepEqual((await b.readSetlists()).map((s) => s.name), ['Set']);
    const again = await b.restoreTree(got.files.map(({ data, ...e }) => e), async (e) => got.files.find((f) => f.path === e.path).data);
    assert.equal(again.counts.unchanged, got.files.length);   // a second restore changes nothing
});

test('app hooks (source pattern): flag-gated, tree only when the library says so, flag key not carried', () => {
    const src = readFileSync(new URL('../src/mtbackup.js', import.meta.url), 'utf8');
    assert.match(src, /folderLib\?\.enabled/g);
    assert.ok(src.includes('tree, now'));
    assert.ok(src.includes('result.treeSkipped'));
    assert.ok(!src.includes('majestictab_folder_library'));
});
