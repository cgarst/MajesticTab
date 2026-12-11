// Run with: node --test tests/bulkImportCustom.test.mjs
// Bulk import: "Import everything as custom music" and opting for a specific Custom Music folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary as createFolderLibrary } from './storage/nativeReadHarness.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';

const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };

let mbCalls = 0;
globalThis.fetch = async () => { mbCalls++; return { ok: true, status: 200, json: async () => ({ recordings: [], 'release-groups': [] }) }; };

const u8 = (s) => new TextEncoder().encode(s);
const noPack = async () => { throw new Error('no pack'); };

const { importToFolder, loadScanResult } = await import('../src/bulkImport/bulkImportTool.js');

test('importToFolder stores custom songs and custom album books into the opted custom music folder', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    s.close();
    const lib = createFolderLibrary({ storage: { getItem: () => null }, ...fake, readPack: noPack });
    await lib.refresh();
    globalThis.majesticFolderLibrary = lib;

    const songFile = { name: 'Spider Walk.txt', arrayBuffer: async () => u8('e|--1-2-3-4--|') };
    const songRow = {
        kind: 'song',
        entry: { ext: 'txt', name: 'Spider Walk.txt' },
        parsed: { title: 'Spider Walk', artist: '', album: '' },
        pick: { source: 'custom', kind: 'song', title: 'Spider Walk', artist: '', album: 'Exercises' },
    };
    assert.equal(await importToFolder(lib, songRow, songFile), 'done');

    const bookFile = { name: 'Scale Patterns.pdf', arrayBuffer: async () => u8('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n') };
    const bookRow = {
        kind: 'album',
        entry: { ext: 'pdf', name: 'Scale Patterns.pdf' },
        parsed: { title: 'Scale Patterns', artist: '', album: 'Scale Patterns' },
        pick: { source: 'custom', kind: 'album', title: 'Scale Patterns', artist: '', album: 'Exercises' },
    };
    assert.equal(await importToFolder(lib, bookRow, bookFile), 'done');

    await lib.refresh();
    const paths = lib.listSongs().map((s) => s.path);
    assert.ok(paths.includes('Custom Music/Exercises/Spider Walk'), `expected Custom Music/Exercises/Spider Walk in ${paths}`);
    assert.ok(paths.includes('Custom Music/Exercises/Books/Scale Patterns'), `expected Custom Music/Exercises/Books/Scale Patterns in ${paths}`);

    // Without a folder, a custom song goes at the top of Custom Music
    const topFile = { name: 'Warmup.txt', arrayBuffer: async () => u8('e|--0-1-2-3--|') };
    const topRow = {
        kind: 'song',
        entry: { ext: 'txt', name: 'Warmup.txt' },
        parsed: { title: 'Warmup', artist: '', album: '' },
        pick: { source: 'custom', kind: 'song', title: 'Warmup', artist: '', album: '' },
    };
    assert.equal(await importToFolder(lib, topRow, topFile), 'done');
    await lib.refresh();
    assert.ok(lib.listSongs().some((s) => s.path === 'Custom Music/Warmup'));
    delete globalThis.majesticFolderLibrary;
});

test('customAll skips MusicBrainz lookups and applies customFolder to scanned rows', async () => {
    mbCalls = 0;
    const { renderBulkImportTool } = await import('../src/bulkImport/bulkImportTool.js');
    // Minimal DOM shim for renderBulkImportTool
    const listeners = {};
    const makeEl = (tag) => ({
        tagName: tag.toUpperCase(),
        className: '',
        dataset: {},
        style: {},
        isConnected: true,
        children: [],
        _html: '',
        set innerHTML(v) { this._html = v; },
        get innerHTML() { return this._html; },
        setAttribute() {},
        appendChild(c) { this.children.push(c); return c; },
        append(...cs) { this.children.push(...cs); },
        replaceChildren(...cs) { this.children = cs; },
        addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
        querySelector() { return null; },
        contains() { return false; },
    });
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.window = globalThis;
    globalThis.document = {
        createElement: makeEl,
        querySelector: () => null,
        activeElement: null,
    };
    try {
        const container = makeEl('div');
        const dispose = renderBulkImportTool(container);
        // Trigger customAll = true and customFolder = 'Originals' via the change listener
        const host = container.children[0];
        const body = host.children[1];
        const root = body.children[0];
        assert.ok(root._html.includes('Import everything as custom music'), 'setup page should offer Import everything as custom music');

        // Simulate checking custom-all and setting custom-folder on the root listeners
        const changeListeners = listeners.change || [];
        for (const fn of changeListeners) fn({ target: { dataset: { act: 'custom-all' }, checked: true } });
        assert.ok(root._html.includes('Custom music folder'), 'custom music folder input should appear when custom-all is checked');
        for (const fn of changeListeners) fn({ target: { dataset: { act: 'custom-folder' }, value: 'Originals' } });

        loadScanResult({
            rootName: 'My Tabs',
            entries: [
                { name: 'Dream Theater - Pull Me Under.txt', path: 'Dream Theater - Pull Me Under.txt', ext: 'txt', dirs: ['My Tabs'], getFile: async () => ({ name: 'Dream Theater - Pull Me Under.txt', arrayBuffer: async () => u8('tab1') }) },
                { name: 'Riff Idea.txt', path: 'Riff Idea.txt', ext: 'txt', dirs: ['My Tabs'], getFile: async () => ({ name: 'Riff Idea.txt', arrayBuffer: async () => u8('tab2') }) },
            ],
        });
        // Wait for async lookups to settle
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(mbCalls, 0, 'MusicBrainz must not be called when customAll is enabled');
        assert.ok(root._html.includes('Custom Music – Dream Theater - Pull Me Under'), 'first file should keep its full file name under custom music');
        assert.ok(root._html.includes('Custom Music – Riff Idea'), 'second file should be paired as custom music');
        assert.ok(root._html.includes('Originals'), 'custom folder should be reflected in row suggestions');
        dispose();
    } finally {
        globalThis.document = prevDoc;
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
    }
});
