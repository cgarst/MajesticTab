// Run with: node --test tests/libraryReadParity.test.mjs
// The native library read (build/tauri/library-read, Rust) must give the same result as the JavaScript reconcile on the same folder.
// Both read the same files on disk: the JavaScript through createNativeFolderStore, the Rust through library-read-cli.
// Compared exactly, except the order of arrays that JavaScript takes from the operating system's directory order (see canon()).
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createNativeFolderStore } from '../src/storage/folderStore.js';
import { reconcile } from '../src/storage/songFolderReconcile.js';
import { sha256 } from '../src/mpak/core/index.js';
import { nodeTauriFs } from './storage/fakes.mjs';
import { baseFixture, writeFixture } from './libraryRead/fixtures.mjs';

const crate = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'tauri', 'library-read');
const build = spawnSync('cargo', ['build', '--quiet'], { cwd: crate, encoding: 'utf8' });
const cli = path.join(crate, 'target', 'debug', 'library-read-cli');
const skip = build.status === null || build.status !== 0 ? `cargo build failed or is missing: ${build.error?.message || build.stderr}` : false;

const plain = (x) => JSON.parse(JSON.stringify(x));
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const byName = (a, b) => (a.name < b.name ? -1 : 1);
/** Arrays whose order JavaScript took from the directory listing are sorted on both sides; every other array is compared in order. */
function canon(r) {
    const x = plain(r);
    for (const root of x.roots) {
        root.files.sort(byPath);
        for (const f of root.flags) if (f.code === 'name-problem') f.names.sort(byName);
    }
    x.unfiled.sort(byPath);
    x.issues.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    return x;
}

const storeOf = (root, opts = {}) => createNativeFolderStore(root, { fs: nodeTauriFs, rootName: '', ...opts });
async function viaJs(root, state) {
    const store = storeOf(root);
    return reconcile(store, { state, hashFile: async (p) => sha256(await store.read(p)) });
}
async function viaRust(root, state, tmp) {
    const args = ['reconcile', root];
    if (state) { const f = path.join(tmp, 'state.json'); await fsp.writeFile(f, JSON.stringify(state)); args.push('--state', f); }
    const run = spawnSync(cli, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
}
async function setup() {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-parity-'));
    const root = path.join(tmp, 'lib');
    await fsp.mkdir(root);
    return { tmp, root };
}

test('a first read: the Rust reconcile equals the JavaScript one', { skip }, async () => {
    const { tmp, root } = await setup();
    await writeFixture(root, baseFixture());
    const js = await viaJs(root, null);
    const rust = await viaRust(root, null, tmp);
    assert.deepEqual(rust.needsJs, []);
    assert.deepEqual(canon(rust.result), canon(js));
    // the fixture really covers what it is for
    const kinds = Object.fromEntries(js.roots.map((r) => [r.path, r.kind]));
    assert.equal(kinds['Band/Album/Both'], 'both-markers');
    assert.equal(kinds['Band/Album/Books/Songbook'], 'book');
    assert.equal(kinds['Band/Album/Books/Songbook/Slice One'], 'song');
    assert.ok(js.roots.some((r) => r.flags.some((f) => f.code === 'case-twin')));
    assert.ok(js.roots.some((r) => r.flags.some((f) => f.code === 'name-problem')));
    assert.ok(js.roots.some((r) => r.flags.some((f) => f.code === 'stem-group-and-score')));
    assert.ok(js.roots.some((r) => r.parts.tabFolders.length === 2 && r.parts.stemGroups.length === 1));
    assert.ok(js.unfiled.length > 0 && js.counts.invisible === 1 && js.counts.rootFiles === 1 && js.counts.reservedFiles === 3 && js.counts.unreadable === 1);
});

test('a second read with the state of the first: moved folder, changed score, removed pack, new song, nothing changed', { skip }, async () => {
    const { tmp, root } = await setup();
    await writeFixture(root, baseFixture());
    const first = await viaJs(root, null);

    // nothing changed
    const same = await viaRust(root, first.state, tmp);
    assert.deepEqual(canon(same.result), canon(await viaJs(root, first.state)));
    assert.deepEqual(same.result.changed, []);

    // a folder renamed outside the app, a score rewritten, a pack removed, a song added
    await fsp.rename(path.join(root, 'Band/Album/Tune'), path.join(root, 'Band/Album/Tune Renamed'));
    await fsp.writeFile(path.join(root, 'Band/Album/Multi/Lead/Lead.gp5'), 'lead, edited');
    await fsp.rm(path.join(root, 'Band/Album/Packed'), { recursive: true });
    await fsp.mkdir(path.join(root, 'Band/Album/Fresh'));
    await fsp.writeFile(path.join(root, 'Band/Album/Fresh/Fresh.gp5'), 'fresh');
    const js = await viaJs(root, first.state);
    const rust = await viaRust(root, first.state, tmp);
    assert.deepEqual(canon(rust.result), canon(js));
    assert.deepEqual(js.renames, [{ from: 'Band/Album/Tune', to: 'Band/Album/Tune Renamed' }]);
    assert.deepEqual(js.removed, ['Band/Album/Packed']);
    assert.ok(js.added.includes('Band/Album/Fresh') && js.changed.includes('Band/Album/Multi'));
    // the hash table drops the hashes of files that are gone
    assert.deepEqual(rust.result.state.hashes, js.state.hashes);
});

test('a state from the Rust read is a state the JavaScript read accepts, and the other way round', { skip }, async () => {
    const { tmp, root } = await setup();
    await writeFixture(root, baseFixture());
    const rust = await viaRust(root, null, tmp);
    const rustState = plain(rust.result.state);
    const again = await viaJs(root, rustState);
    assert.deepEqual(again.changed, []);
    assert.deepEqual(canon((await viaRust(root, rustState, tmp)).result), canon(again));
    const js = await viaJs(root, null);
    const back = await viaRust(root, js.state, tmp);
    assert.deepEqual(back.result.changed, []);
    assert.deepEqual(canon(back.result), canon(await viaJs(root, js.state)));
});

test('the listing: versions, times and iCloud placeholders match the JavaScript store', { skip }, async () => {
    const { root } = await setup();
    await writeFixture(root, baseFixture());
    await fsp.writeFile(path.join(root, 'Band/Album/Tune/.Away.gp5.icloud'), 'stub');
    await fsp.writeFile(path.join(root, 'Band/Album/Tune/.Here.gp5.icloud'), 'stub');
    await fsp.writeFile(path.join(root, 'Band/Album/Tune/Here.gp5'), 'here too');
    for (const stubs of [false, true]) {
        const js = (await storeOf(root, stubs ? { icloud: {} } : {}).list('')).map(({ path: p, size, version, modifiedTime }) => ({ path: p, size, version, modifiedTime }));
        const run = spawnSync(cli, ['list', root, ...(stubs ? ['--stubs'] : [])], { encoding: 'utf8', maxBuffer: 1 << 28 });
        assert.equal(run.status, 0, run.stderr);
        const rust = JSON.parse(run.stdout).map(({ path: p, size, version, modifiedTime }) => ({ path: p, size, version, modifiedTime }));
        assert.deepEqual(rust.sort(byPath), js.sort(byPath));
        if (stubs) assert.ok(js.some((e) => e.path === 'Band/Album/Tune/Away.gp5' && e.version === 'evicted') && !js.some((e) => e.path.endsWith('Here.gp5') && e.version === 'evicted'));
    }
});
