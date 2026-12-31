// Run with: node --test tests/libraryReadNative.test.mjs
// The page's use of the native read (src/libraryReadNative.js, folderLibrary.js readTree): what a library lists from the Rust crate's events on the
// first read and after changes, what the saved views spare a later launch, and what a failure leaves listed.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createFolderLibrary } from '../src/folderLibrary.js';
import { createNativeFolderStore } from '../src/storage/folderStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { baseFixture, writeFixture } from './libraryRead/fixtures.mjs';
import { packFixture, docFixture } from './libraryRead/packs.mjs';
import { nodeTauriFs } from './storage/fakes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const crate = path.join(here, '..', 'build', 'tauri', 'library-read');
const build = spawnSync('cargo', ['build', '--quiet'], { cwd: crate, encoding: 'utf8' });
const cli = path.join(crate, 'target', 'debug', 'library-read-cli');
const skip = build.status !== 0 ? `cargo build failed or is missing: ${build.error?.message || build.stderr}` : false;
const plain = (x) => JSON.parse(JSON.stringify(x));

async function folder() {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-native-'));
    const root = path.join(tmp, 'lib');
    await fsp.mkdir(root);
    const files = { ...(await baseFixture()), ...(await packFixture()), ...docFixture() };
    files['Docs/StemsUgly/song.json'] = Buffer.from('{"format":"majestictab_song","version":1}');
    files['Docs/StemsUgly/Ugly/stems.json'] = Buffer.from('{ nope');
    for (const name of ['Equinox', 'Prelude']) files[`Bundles/Real ${name}/${name}.mpak`] = await fsp.readFile(path.join(here, `${name}.mpak`));
    await writeFixture(root, files);
    return { tmp, root };
}

/** The native read's stand-in: the crate's CLI runs the whole read, and its events are replayed to the page as the app's channel would. */
function cliRead(tmp, root, log) {
    return async (place, state, known, onEvent) => {
        log.push({ place, hadState: Boolean(state), known: Object.keys(known).length });
        const args = ['read', root];
        if (state) { const f = path.join(tmp, 'state.json'); await fsp.writeFile(f, JSON.stringify(state)); args.push('--state', f); }
        const k = path.join(tmp, 'known.json'); await fsp.writeFile(k, JSON.stringify(known)); args.push('--known', k);
        const run = spawnSync(cli, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
        assert.equal(run.status, 0, run.stderr);
        const out = JSON.parse(run.stdout);
        for (const e of out.events) onEvent(e);
        return out.finish;
    };
}

function library(root, nativeRead, name) {
    const store = Object.assign(createNativeFolderStore(root, { fs: nodeTauriFs, rootName: '' }), { libraryPlace: { kind: 'folder', root }, cacheName: name });
    return createFolderLibrary({ storage: { getItem: () => null }, ...createFakeIndexedDb(), createStore: async () => store, cacheName: name, nativeRead });
}

const listed = (lib) => plain(lib.listSongs()).map((x) => ({
    ...x,
    problems: (x.problems || []).map((p) => (p.code === 'pack-unreadable' && /^manifest is not (?:valid )?JSON/.test(p.detail || '') ? { ...p, detail: 'manifest is not valid JSON' } : p)),
}));

test('a first read with the native events lists the library', { skip }, async () => {
    const { tmp, root } = await folder();
    const calls = [];
    const native = library(root, cliRead(tmp, root, calls), 'native');
    await native.refresh();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].place, { kind: 'path', root, stubs: false });
    assert.ok(listed(native).length > 8);
    assert.ok(listed(native).some((s) => s.path === 'Bundles/NotJson'));
    assert.ok(Object.keys(native.snapshot().reconciled.state.hashes).length > 0);
});

test('a later read after a rename, an edit, a removal and a new song updates the list without re-reading held songs', { skip }, async () => {
    const { tmp, root } = await folder();
    const calls = [];
    const native = library(root, cliRead(tmp, root, calls), 'native2');
    await native.refresh();
    const when = new Date(1_700_000_900_000);
    await fsp.rename(path.join(root, 'Band/Album/Tune'), path.join(root, 'Band/Album/Tune Renamed'));
    await fsp.writeFile(path.join(root, 'Band/Album/Multi/Lead/Lead.gp5'), 'lead, edited');
    await fsp.rm(path.join(root, 'Band/Album/Packed'), { recursive: true });
    await fsp.mkdir(path.join(root, 'Band/Album/Fresh'));
    await fsp.writeFile(path.join(root, 'Band/Album/Fresh/Fresh.gp5'), 'fresh');
    for (const f of ['Band/Album/Multi/Lead/Lead.gp5', 'Band/Album/Fresh/Fresh.gp5']) await fsp.utimes(path.join(root, f), when, when);
    await native.refresh();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].hadState, true);
    assert.ok(calls[1].known > 5, 'the songs the page holds are not read again');
    assert.ok(native.getSong('Band/Album/Tune Renamed'));
    assert.equal(native.getSong('Band/Album/Tune'), null);
    assert.equal(native.getSong('Band/Album/Packed'), null);
    assert.ok(native.getSong('Band/Album/Fresh'));
});

test('a native read that fails or is stopped: cancelled keeps the list untouched, errors reject', { skip }, async () => {
    const { root } = await folder();
    const cancelled = library(root, async () => ({ status: 'cancelled' }), 'cancelled');
    await cancelled.refresh();
    assert.deepEqual(listed(cancelled), []);
    for (const [name, native] of [
        ['failed', async () => ({ status: 'failed', why: 'x' })],
        ['throws', async () => { throw new Error('boom'); }],
        ['no native read here', async () => null],
    ]) {
        const lib = library(root, native, `fb-${name}`);
        await assert.rejects(() => lib.refresh(), name);
    }
});

test('a new session does not read again the song folders whose files are unchanged, and reads the ones that changed', { skip }, async () => {
    const { tmp, root } = await folder();
    const idb = createFakeIndexedDb();
    const make = (nativeRead) => {
        const store = Object.assign(createNativeFolderStore(root, { fs: nodeTauriFs, rootName: '' }), { libraryPlace: { kind: 'folder', root }, cacheName: 'warm', close() {} });
        return createFolderLibrary({ storage: { getItem: () => null }, ...idb, createStore: async () => store, cacheName: 'warm', nativeRead });
    };
    const calls = [];
    const songsRead = [];
    const allSongEvents = [];
    const counting = (read) => async (place, state, known, onEvent) => read(place, state, known, (e) => {
        if (e.type === 'song') { allSongEvents.push(e.path); if (e.view) songsRead.push(e.path); }
        onEvent(e);
    });
    const first = make(counting(cliRead(tmp, root, calls)));
    await first.refresh();
    const total = songsRead.length;
    assert.ok(total > 8);
    assert.equal(allSongEvents.length, total, 'Rust reads every song in the fixture natively');
    first.close();

    // the app starts again: nothing is in memory, and nothing changed
    songsRead.length = 0;
    allSongEvents.length = 0;
    const second = make(counting(cliRead(tmp, root, calls)));
    await second.refresh();
    assert.ok(calls[1].known >= allSongEvents.length);
    assert.equal(allSongEvents.length, 0, 'no song folder is read again');
    assert.equal(songsRead.length, 0, 'no song folder Rust can read is read again');
    assert.deepEqual(listed(second), listed(first));
    second.close();

    // one folder changes while the app is closed
    await fsp.writeFile(path.join(root, 'Band/Album/Multi/Lead/Lead.gp5'), 'lead, edited');
    songsRead.length = 0;
    const third = make(counting(cliRead(tmp, root, calls)));
    await third.refresh();
    assert.deepEqual(songsRead, ['Band/Album/Multi']);
    third.close();

    // saved views of another format are dropped and read again
    const db = await new Promise((ok, no) => { const r = idb.indexedDB.open('warm', 2); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    await new Promise((ok) => { const tx = db.transaction(['inputs'], 'readwrite'); const st = tx.objectStore('inputs'); st.getAll().onsuccess = (e) => { for (const row of e.target.result) st.put({ ...row, format: -1 }); tx.oncomplete = ok; }; });
    songsRead.length = 0;
    const fourth = make(counting(cliRead(tmp, root, calls)));
    await fourth.refresh();
    assert.equal(songsRead.length, total);
    assert.deepEqual(listed(fourth), listed(third));
});

test('a song folder that cannot be read keeps what was listed of it, or is left out, and the rest of the library is listed', { skip }, async () => {
    const { tmp, root } = await folder();
    let broken = [];
    const read = cliRead(tmp, root, []);
    const native = library(root, (place, state, known, onEvent) => read(place, state, known, (e) => onEvent(broken.includes(e.path) && e.type === 'song' ? { type: 'song', path: e.path, error: 'no' } : e)), 'broken');
    broken = ['Band/Album/Big'];
    await native.refresh();
    assert.equal(native.getSong('Band/Album/Big'), null);
    assert.ok(native.getSong('Band/Album/Multi'));
    assert.ok(native.listSongs().every(Boolean));
    broken = [];
    await native.refresh();
    assert.ok(native.getSong('Band/Album/Big'), 'the next read tries it again');
    await fsp.writeFile(path.join(root, 'Band/Album/Big/Big.gp5'), 'edited');
    broken = ['Band/Album/Big'];
    const before = native.getSong('Band/Album/Big');
    await native.refresh();
    assert.equal(native.getSong('Band/Album/Big'), before);
});

test('a saved row from before the views were made natively is read again, not used', { skip }, async () => {
    const { tmp, root } = await folder();
    const idb = createFakeIndexedDb();
    const make = () => {
        const store = Object.assign(createNativeFolderStore(root, { fs: nodeTauriFs, rootName: '' }), { libraryPlace: { kind: 'folder', root }, cacheName: 'old', close() {} });
        return createFolderLibrary({ storage: { getItem: () => null }, ...idb, createStore: async () => store, cacheName: 'old', nativeRead: cliRead(tmp, root, []) });
    };
    const first = make();
    await first.refresh();
    first.close();
    const db = await new Promise((ok, no) => { const r = idb.indexedDB.open('old', 2); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    // the row as format 5 had it: what was gathered, no view
    await new Promise((ok) => { const tx = db.transaction(['inputs'], 'readwrite'); const st = tx.objectStore('inputs'); st.getAll().onsuccess = (e) => { for (const row of e.target.result) st.put({ path: row.path, fingerprint: row.fingerprint, book: row.book, format: 5, inputs: { songJson: null, packs: [] } }); tx.oncomplete = ok; }; });
    const second = make();
    await second.refresh();
    assert.deepEqual(listed(second), listed(first));
});

test('a song with a score that could not be read is read again by the next read', { skip }, async () => {
    const { tmp, root } = await folder();
    let unread = true;
    const songs = [];
    const read = cliRead(tmp, root, []);
    const native = library(root, (place, state, known, onEvent) => read(place, unread ? null : state, known, (e) => {
        if (e.type === 'song' && e.path === 'Band/Album/Big') {
            songs.push(e.path);
            if (unread) for (const s of e.view.scores) Object.assign(s, { sha256: null, hashPending: true });
        }
        onEvent(e);
    }), 'unread');
    await native.refresh();
    assert.ok(native.getSong('Band/Album/Big').scores[0].hashPending);
    unread = false;
    await native.refresh();
    assert.equal(songs.length, 2);
    assert.ok(native.getSong('Band/Album/Big').scores[0].sha256);
});
