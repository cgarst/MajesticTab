// Run with: node --test tests/storageFolder.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createBrowserFolderStore, createNativeFolderStore } from '../src/storage/folderStore.js';
import { runConformance } from './storage/conformance.mjs';
import { FakeDirHandle, nodeTauriFs } from './storage/fakes.mjs';

runConformance('browser folder store', async () => {
    const s = createBrowserFolderStore(new FakeDirHandle('Backups'));
    await s.open({ create: true });
    return s;
});

const tmpRoots = [];
runConformance('native folder store (real disk)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    const s = createNativeFolderStore(dir, { fs: nodeTauriFs });
    await s.open({ create: true });
    return s;
});

runConformance('native folder store without file handles (fallback streaming)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    const { open: _open, ...noHandles } = nodeTauriFs;
    const s = createNativeFolderStore(dir, { fs: noHandles });
    await s.open({ create: true });
    return s;
});

test('native store: streaming is on when the fs has file handles and writes the pieces through a temporary file', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    const s = createNativeFolderStore(dir, { fs: nodeTauriFs });
    await s.open({ create: true });
    assert.equal(s.capabilities.stream, true);
    let seenPartial = false;
    async function* pieces() { yield new Uint8Array([1, 2]); seenPartial = (await fsp.readdir(path.join(dir, 'MajesticTab Library', 'p'))).some((n) => n.endsWith('.part')); yield new Uint8Array([3]); }
    await s.writeChunks('p/q.bin', pieces(), { ifVersion: null });
    assert.equal(seenPartial, true);
    assert.deepEqual((await fsp.readdir(path.join(dir, 'MajesticTab Library', 'p'))), ['q.bin']);
});

test('native store: a range read reads only that range through a file handle, never the whole file', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    let wholeReads = 0;
    const fs = { ...nodeTauriFs, readFile: async (...a) => { wholeReads++; return nodeTauriFs.readFile(...a); } };
    const s = createNativeFolderStore(dir, { fs });
    await s.open({ create: true });
    const bytes = new Uint8Array(5000).map((_, i) => i % 256);
    await s.write('A/p.mpak', bytes);
    assert.equal(s.capabilities.rangeRead, true);
    assert.deepEqual(await s.read('A/p.mpak', { range: { start: 4990, end: 5000 } }), bytes.slice(4990));
    assert.deepEqual(await s.read('A/p.mpak', { range: { start: 10, end: 20 } }), bytes.slice(10, 20));
    assert.deepEqual(await s.read('A/p.mpak', { range: { start: 4000 } }), bytes.slice(4000), 'an open end reads to the end of the file');
    assert.deepEqual(await s.read('A/p.mpak', { range: { start: 4990, end: 9000 } }), bytes.slice(4990), 'a range past the end stops at the end');
    assert.equal((await s.read('A/p.mpak', { range: { start: 30, end: 30 } })).length, 0);
    assert.equal(wholeReads, 0);
    await assert.rejects(s.read('A/missing.mpak', { range: { start: 0, end: 4 } }), /No such file/);
});

test('native store: hidden files and folders (.DS_Store, ._ files, .Trashes) are never listed or touched, so a refused stat on one cannot stop the listing', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    // the app's file access refuses dot names, as the desktop app's scope does
    const refuse = (fn) => async (p, ...rest) => { if (/(^|[\\/])\.[^\\/]/.test(path.basename(p)) || /[\\/]\.[^\\/]+[\\/]/.test(p)) throw new Error(`forbidden path: ${p}`); return fn(p, ...rest); };
    const fs = { ...nodeTauriFs, stat: refuse(nodeTauriFs.stat), readDir: refuse(nodeTauriFs.readDir) };
    const s = createNativeFolderStore(dir, { fs, rootName: null });
    await s.open({ create: true });
    await s.write('Band/Album/Song/song.json', new Uint8Array([123, 125]));
    await fsp.writeFile(path.join(dir, 'Band', '.DS_Store'), 'x');
    await fsp.writeFile(path.join(dir, 'Band', 'Album', 'Song', '._song.json'), 'x');
    await fsp.mkdir(path.join(dir, '.Trashes', 'x'), { recursive: true });
    await fsp.writeFile(path.join(dir, '.Trashes', 'x', 'old.gp'), 'x');
    assert.deepEqual((await s.list()).map((e) => e.path), ['Band/Album/Song/song.json']);
});

test('native store: open without create is false until created, partial files never show in list', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    const s = createNativeFolderStore(dir, { fs: nodeTauriFs });
    assert.equal(await s.open({ create: false }), false);
    await s.open({ create: true });
    await fsp.writeFile(path.join(dir, 'MajesticTab Library', 'x.bin.part'), 'half');
    assert.deepEqual(await s.list(), []);
});

test('native store: a failed write leaves no .part file and keeps the old bytes', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    let failRename = false;
    const fs = { ...nodeTauriFs, rename: async (a, b) => { if (failRename) throw new Error('disk full'); return nodeTauriFs.rename(a, b); } };
    const s = createNativeFolderStore(dir, { fs });
    await s.open({ create: true });
    await s.write('a.bin', new Uint8Array([1]));
    failRename = true;
    await assert.rejects(() => s.write('a.bin', new Uint8Array([2])), /disk full/);
    assert.deepEqual([...await s.read('a.bin')], [1]);
    assert.deepEqual(await fsp.readdir(path.join(dir, 'MajesticTab Library')), ['a.bin']);
});

test('native store: empty folders are pruned after the last delete', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    const s = createNativeFolderStore(dir, { fs: nodeTauriFs });
    await s.open({ create: true });
    await s.write('packs/a/score/x.gp', new Uint8Array([1]));
    await s.delete('packs/a/score/x.gp');
    assert.deepEqual(await fsp.readdir(path.join(dir, 'MajesticTab Library')), []);
});

test.after(async () => { for (const d of tmpRoots) await fsp.rm(d, { recursive: true, force: true }); });

test('native folder store: move is a rename that keeps the version, and prunes the emptied folder', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-move-'));
    try {
        const s = createNativeFolderStore(dir, { fs: nodeTauriFs });
        await s.open({ create: true });
        assert.equal(s.capabilities.move, true);
        const { version } = await s.write('old/dir/f.bin', new Uint8Array([1, 2]));
        const moved = await s.move('old/dir/f.bin', 'new/f.bin', { ifVersion: version });
        assert.equal(moved.version, version);
        assert.deepEqual((await s.list()).map((e) => e.path), ['new/f.bin']);
        await assert.rejects(() => fsp.stat(path.join(dir, 'MajesticTab Library', 'old')), /ENOENT/);
        await s.write('new/g.bin', new Uint8Array([3]));
        await assert.rejects(() => s.move('new/f.bin', 'new/g.bin'), /already exists/);
        await assert.rejects(() => s.move('new/f.bin', 'new/G.bin'), /collides|already exists/);
        assert.deepEqual([...await s.read('new/f.bin')], [1, 2]);
    } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('native folder store: Windows\' "path not found" (os error 3, a bare string) is a missing file, so a first write into a new folder works', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-win-'));
    tmpRoots.push(dir);
    const winErrors = (fn) => async (p, ...rest) => {
        try { return await fn(p, ...rest); } catch (err) {
            if (err?.code === 'ENOENT') throw `failed: ${p} with error: The system cannot find the path specified. (os error 3)`;
            throw err;
        }
    };
    const s = createNativeFolderStore(dir, { fs: { ...nodeTauriFs, stat: winErrors(nodeTauriFs.stat), readDir: winErrors(nodeTauriFs.readDir) } });
    await s.open({ create: true });
    assert.equal(await s.stat('Artist/Song/song.json'), null);
    await s.write('Artist/Song/song.json', new Uint8Array([1]), { ifVersion: null });
    assert.deepEqual([...await s.read('Artist/Song/song.json')], [1]);
});

// Android (writePiece): Tauri posts bytes as a JSON array there, so no call may carry a whole large file
runConformance('native folder store writing in pieces (Android)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    const s = createNativeFolderStore(dir, { fs: nodeTauriFs, writePiece: 3 });
    await s.open({ create: true });
    return s;
});

test('native store: with a piece size no call carries more, and a call that takes fewer bytes loses none', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-store-'));
    tmpRoots.push(dir);
    const sizes = [];
    const fs = {
        ...nodeTauriFs,
        writeFile: async (p, bytes, ...rest) => { sizes.push(bytes.length); return nodeTauriFs.writeFile(p, bytes, ...rest); },
        open: async (...args) => {
            const fh = await nodeTauriFs.open(...args);
            const write = fh.write.bind(fh);
            fh.write = async (b) => { sizes.push(b.length); return write(b.subarray(0, Math.min(b.length, 700))); };
            return fh;
        },
    };
    const s = createNativeFolderStore(dir, { fs, writePiece: 1000 });
    await s.open({ create: true });
    const bytes = Uint8Array.from({ length: 4321 }, (_, i) => i % 251);
    await s.write('a.bin', bytes);
    await s.writeChunks('b.bin', (async function* () { yield bytes; }()));
    assert.deepEqual(new Uint8Array(await s.read('a.bin')), bytes);
    assert.deepEqual(new Uint8Array(await s.read('b.bin')), bytes);
    assert.ok(Math.max(...sizes) <= 1000, `largest call ${Math.max(...sizes)}`);
});
