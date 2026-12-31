// Run with: node --test tests/storageMtbackup.test.mjs
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeBackup, openBackup, blobSource, BACKUP_VERSION, OLD_BACKUP_MESSAGE } from '../src/storage/mtbackup.js';
import { emptyLibraryDoc, toProfileDoc } from '../src/storage/libraryDocs.js';
import { concatParts, zipParts, MpakError } from '../src/mpak/pack.js';
import { sha256 } from '../src/utils/sha256.js';

const enc = new TextEncoder();
const docs = () => ({ libraryDoc: emptyLibraryDoc(), profileDoc: toProfileDoc({}) });
const file = async (path, data) => ({ path, sha256: await sha256(data), data });
const zipOf = async (header, extra = []) => new Blob([await concatParts((await zipParts([{ name: 'backup.json', data: enc.encode(JSON.stringify(header)) }, ...extra])).parts)]);

test('a backup holds the library files, the SoundFonts, the Classical tab archive and the profile', async () => {
    const blob = await writeBackup({
        ...docs(), profileDoc: toProfileDoc({ settings: { theme: 'dark' } }), now: 1700000000000, appVersion: '9',
        tree: { device: 'd1', files: [await file('A/B/C/song.json', enc.encode('{}'))] },
        soundFonts: [{ id: 'f1', name: 'Piano.sf2', addedAt: 5, data: new Uint8Array([1, 2, 3]) }],
        classtab: [{ id: 'c1', name: 'classtab.zip', data: new Uint8Array([4, 5]) }],
    });
    const b = await openBackup(blobSource(blob));
    assert.equal(b.header.version, BACKUP_VERSION);
    assert.equal(b.header.summary.treeFiles, 1);
    assert.deepEqual(b.missing, []);
    assert.deepEqual([...await b.readTree(b.tree[0])], [...enc.encode('{}')]);
    assert.deepEqual([...await b.read(b.soundFonts[0])], [1, 2, 3]);
    assert.deepEqual([...await b.read(b.classtab[0])], [4, 5]);
    assert.equal(b.header.profile.settings.theme, 'dark');
    // v1.2.11 and v1.2.12 require these
    assert.ok(b.header.library);
    assert.deepEqual(b.header.packs, []);
});

test('more files than one pack may hold entries is fine', async () => {
    const tiny = new Uint8Array([1]);
    const files = await Promise.all(Array.from({ length: 1500 }, (_, i) => file(`A/B/S${i}/x.txt`, tiny)));
    const b = await openBackup(blobSource(await writeBackup({ ...docs(), tree: { files } })));
    assert.equal(b.tree.length, 1500);
});

test('file names that would collide or are unsafe are made unique and safe', async () => {
    const blob = await writeBackup({
        ...docs(),
        soundFonts: [{ id: 'a', name: '../evil/Piano.sf2', data: new Uint8Array([1]) }, { id: 'b', name: 'piano.SF2', data: new Uint8Array([2]) }],
    });
    const paths = (await openBackup(blobSource(blob))).soundFonts.map((f) => f.path);
    assert.equal(new Set(paths.map((p) => p.toLowerCase())).size, 2);
    assert.ok(paths.every((p) => /^soundfonts\/[A-Za-z0-9._-]+$/.test(p)), paths.join());
});

test('refuses what is not a backup and a newer backup', async () => {
    await assert.rejects(() => openBackup(blobSource(new Blob([enc.encode('hello')]))), MpakError);
    await assert.rejects(async () => openBackup(blobSource(await zipOf({ format: 'majestictab_backup', version: 5 }))), /newer version/);
    await assert.rejects(async () => openBackup(blobSource(await zipOf({ format: 'other', version: 4 }))), /not a MajesticTab backup/);
});

test('refuses every backup from before the folder library', async () => {
    const old = new RegExp(OLD_BACKUP_MESSAGE.replace(/\./g, '\\.'));
    // one JSON document, plain and gzipped
    for (const bytes of [enc.encode('{"app":"MajesticTab"'), enc.encode('\ufeff \n{"app"'), new Uint8Array([0x1f, 0x8b, 8, 0])]) {
        await assert.rejects(() => openBackup(blobSource(new Blob([bytes]))), old);
    }
    // a ZIP of packs, version 3
    await assert.rejects(async () => openBackup(blobSource(await zipOf({ format: 'majestictab_backup', version: 3 }))), old);
    // version 4 written before the library was converted: packs, and no song files
    const unconverted = { format: 'majestictab_backup', version: 4, packs: [{ packId: 's0', path: 'packs/s0.mpak' }], tree: [{ path: '_library/pins/x.json', archive: 'tree/_library/pins/x.json' }] };
    await assert.rejects(async () => openBackup(blobSource(await zipOf(unconverted))), old);
});

test('a file that is a Blob goes into the backup as a slice of it, not as bytes read into the page', async () => {
    const big = new Blob([new Uint8Array(3 * 1024 * 1024 + 123).map((_, i) => i % 251)]); // past the 1 MB read size
    const sliced = [];
    const realSlice = big.slice.bind(big);
    big.slice = (...args) => { sliced.push(args); return realSlice(...args); };
    const blob = await writeBackup({ ...docs(), tree: { files: [{ path: 'A/B/C/a.flac', sha256: 'a'.repeat(64), data: big }] } });
    // one slice for the whole file (plus the reads that check it), not one per megabyte copied into memory
    assert.ok(sliced.some(([a, b]) => a === 0 && b === big.size), 'the file was handed on whole');
    const b = await openBackup(blobSource(blob));
    assert.deepEqual(await b.readTree(b.tree[0]), new Uint8Array(await big.arrayBuffer()));
});
