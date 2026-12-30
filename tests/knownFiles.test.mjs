// A server library's file list answers for sizes and versions, on the client and for a short while on the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeServer, KEY, URL_ } from './storage/fakeAppsScript.mjs';
import { createHttpLibraryStore } from '../src/storage/httpLibraryStore.js';
import { withKnownFiles } from '../src/storage/knownFiles.js';
import { withMediaCache } from '../src/storage/mediaCache.js';

const PATH = 'Band/Song/tab.gp5';
const bytes = (n, v) => new Uint8Array(n).fill(v);

function memoryFs() {
    const files = new Map();
    const get = (p) => { if (!files.has(p)) throw new Error('no file'); return files.get(p); };
    return {
        mkdir: async () => {}, readFile: async (p) => get(p).slice(), readTextFile: async (p) => get(p),
        writeFile: async (p, b) => { files.set(p, b.slice()); }, writeTextFile: async (p, t) => { files.set(p, t); }, remove: async (p) => { files.delete(p); },
    };
}

async function setup() {
    const server = createFakeServer();
    const ops = [];
    const fetch = (url, options) => { if (url === URL_) ops.push(JSON.parse(options.body).op); return server.fetch(url, options); };
    const open = async () => {
        const store = createHttpLibraryStore({ url: URL_, key: KEY, fetch, wait: async () => {} });
        await store.open();
        return store;
    };
    const fs = memoryFs();
    const device = withKnownFiles(await open());
    const cache = withMediaCache(device, { place: async () => ({ fs, root: '/media' }) });
    const other = await open();
    await other.write(PATH, bytes(10, 1));
    return { server, ops, device, cache, other };
}

test('a listed file is read without asking about it first', async () => {
    const { ops, device, cache } = await setup();
    await device.list();
    ops.length = 0;
    assert.deepEqual(await device.read(PATH), bytes(10, 1));
    await cache.idle();
    assert.deepEqual(await device.read(PATH), bytes(10, 1));
    assert.deepEqual(ops, ['read']);
    assert.equal(device.absent('Band/Song/gone.m4a'), true);
    assert.equal(device.absent(PATH), false);
});

test('a write here, and a change noticed while downloading, forget the version', async () => {
    const { device, cache, other } = await setup();
    await device.list();
    await other.write(PATH, bytes(10, 2));
    assert.deepEqual(await device.read(PATH), bytes(10, 2));
    assert.equal(device.known(PATH), null);
    await device.write(PATH, bytes(12, 3));
    await cache.idle();
    assert.equal(device.absent(PATH), false);
    assert.deepEqual(await device.read(PATH), bytes(12, 3));
});

test('the server does not answer from before its own change', async () => {
    const { device, other } = await setup();
    assert.equal((await device.stat(PATH)).size, 10);
    await other.write(PATH, bytes(20, 4));
    assert.equal((await device.stat(PATH)).size, 20);
    await other.delete(PATH);
    assert.equal(await device.stat(PATH), null);
});

test('the server keeps a folder for reading binaries, until it changes it', async () => {
    const { device, other, server } = await setup();
    assert.deepEqual(await other.read(PATH), bytes(10, 1));
    const queries = () => server.queries;
    let before = queries();
    await other.read(PATH);
    assert.equal(queries() - before, 1);   // the bytes only: the folder is not listed again
    await device.write(PATH, bytes(30, 5));
    assert.deepEqual(await other.read(PATH), bytes(30, 5));
});
