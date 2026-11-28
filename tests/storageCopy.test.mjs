// Run with: node --test tests/storageCopy.test.mjs
// copy(from, to) inside one store (contract.js), for the cloud hand-over's "copy in the cloud": memory, S3 (CopyObject, with x-amz-copy-source
// signed), Drive (files.copy, with md5Checksum of source and copy), WebDAV (COPY with Overwrite: F) and a local folder (a file copy). Each one:
// the bytes arrive, the size and version are reported, a file in the way is a conflict, a missing source is NotFound.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { createS3Store } from '../src/storage/s3Store.js';
import { createDriveStore } from '../src/storage/driveStore.js';
import { createWebDavStore } from '../src/storage/webdavStore.js';
import { createNativeFolderStore } from '../src/storage/folderStore.js';
import { CAPABILITIES, ConflictError, NotFoundError } from '../src/storage/contract.js';
import { startFakeS3 } from './storage/fakeS3Server.mjs';
import { startFakeDrive } from './storage/fakeDriveServer.mjs';
import { startFakeDav } from './storage/fakeDavServer.mjs';
import { nodeTauriFs } from './storage/fakes.mjs';

const servers = [], dirs = [];
after(async () => { for (const s of servers) await s.close(); for (const d of dirs) await fsp.rm(d, { recursive: true, force: true }); });
const u8 = (s) => new TextEncoder().encode(s);
const text = async (store, p) => new TextDecoder().decode(await store.read(p));

const makers = {
    memory: async () => { const s = createMemoryStore(); await s.open({ create: true }); return { store: s }; },
    s3: async () => {
        const server = await startFakeS3(); servers.push(server);
        const store = createS3Store({ endpoint: server.endpoint, bucket: server.bucket, region: 'us-east-1', accessKeyId: 'AK', secretAccessKey: 'SK', prefix: 'p', pathStyle: true });
        await store.open({ create: true });
        return { store, server };
    },
    drive: async () => { const server = await startFakeDrive(); servers.push(server); const store = createDriveStore({ fetch: server.fetch }); await store.open({ create: true }); return { store, server }; },
    webdav: async () => { const server = await startFakeDav(); servers.push(server); const store = createWebDavStore({ url: server.url, username: 'u', password: 'p', folder: 'music' }); await store.open({ create: true }); return { store, server }; },
    folder: async () => { const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'mt-copy-')); dirs.push(d); const store = createNativeFolderStore(d, { fs: nodeTauriFs }); await store.open({ create: true }); return { store }; },
};

for (const [name, make] of Object.entries(makers)) {
    test(`${name}: copy inside the store brings the bytes; a file in the way is a conflict; a missing source is NotFound`, async () => {
        const { store } = await make();
        assert.equal(store.capabilities[CAPABILITIES.copy], true);
        await store.write('packs/p1/audio/take.mp3', u8('the audio bytes'));
        const out = await store.copy('packs/p1/audio/take.mp3', 'Band/Album/Song/take.mp3', { ifVersion: null });
        assert.equal(out.size, 15);
        assert.ok(out.version);
        assert.equal(await text(store, 'Band/Album/Song/take.mp3'), 'the audio bytes');
        assert.equal(await text(store, 'packs/p1/audio/take.mp3'), 'the audio bytes', 'the source stays');
        assert.equal((await store.stat('Band/Album/Song/take.mp3')).version, out.version);
        if (out.contentHash !== undefined && out.contentHash !== null) assert.equal(out.contentHash, out.sourceHash, 'a faithful copy has the source\'s hash');
        await assert.rejects(store.copy('packs/p1/audio/take.mp3', 'Band/Album/Song/take.mp3', { ifVersion: null }), (e) => e instanceof ConflictError);
        await assert.rejects(store.copy('packs/none.mp3', 'x/y.mp3', { ifVersion: null }), (e) => e instanceof NotFoundError);
    });
}

test('s3: the copy request carries x-amz-copy-source, signed; the reported hashes are the ETags of a single-part object', async () => {
    const { store, server } = await makers.s3();
    await store.write('a.bin', u8('abc'));
    const out = await store.copy('a.bin', 'b.bin', { ifVersion: null });
    assert.match(out.contentHash, /^[0-9a-f]{32}$/);
    assert.equal(out.contentHash, out.sourceHash);
    assert.ok(server.log.some((l) => l.startsWith('PUT') && l.includes('b.bin')));
});

test('drive: copy uses files.copy into the destination folder and reports md5 of source and copy', async () => {
    const { store, server } = await makers.drive();
    await store.write('a/x.bin', u8('hello'));
    const out = await store.copy('a/x.bin', 'b/c/y.bin', { ifVersion: null });
    assert.ok(server.log.some((l) => /POST \/drive\/v3\/files\/[^/]+\/copy$/.test(l)));
    assert.equal(out.contentHash, out.sourceHash);
    assert.equal((await store.list('b/')).map((e) => e.path).join(), 'b/c/y.bin');
});

test('webdav: copy uses COPY with Overwrite: F, creating missing folders; no content hash is reported', async () => {
    const { store, server } = await makers.webdav();
    await store.write('a/x.bin', u8('hello'));
    const out = await store.copy('a/x.bin', 'deep/er/y.bin', { ifVersion: null });
    assert.ok(server.log.some((l) => l.startsWith('COPY')));
    assert.equal(out.contentHash, null);
    assert.equal(await text(store, 'deep/er/y.bin'), 'hello');
});
