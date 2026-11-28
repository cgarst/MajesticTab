// Run with: node --test tests/conversionPrompt.test.mjs
// The conversion at startup (conversionPrompt.js): asked only when the old library has songs and no conversion finished, or one is unfinished;
// "Not now" makes this run files-only (libraryHere.js) and the next start asks again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MANIFEST_KEY } from '../src/storage/libraryConversion.js';

const kvOf = (m) => { const map = new Map(m ? [[MANIFEST_KEY, m]] : []); return { get: async (k) => map.get(k) ?? null, put: async (k, v) => map.set(k, v) }; };
const libWith = (manifest) => ({ enabled: true, conversionContext: async () => ({ kv: kvOf(manifest) }) });

test('conversionNeeded: songs and nothing converted asks; none, done or no folder library does not; unfinished asks', async () => {
    const { conversionNeeded } = await import('../src/conversionPrompt.js');
    assert.equal(await conversionNeeded(libWith(null), { countOldSongs: async () => 12 }), true);
    assert.equal(await conversionNeeded(libWith(null), { countOldSongs: async () => 0 }), false, 'an empty old library starts in the new one');
    assert.equal(await conversionNeeded(libWith({ state: 'done' }), { countOldSongs: async () => 12 }), false);
    assert.equal(await conversionNeeded(libWith({ state: 'stopped' }), { countOldSongs: async () => 12 }), true);
    assert.equal(await conversionNeeded({ enabled: false }, { countOldSongs: async () => 12 }), false);
    assert.equal(await conversionNeeded(null), false);
});

test('Not now: this run has no library and is not asked again; a new session asks', async () => {
    const h = await import('../src/libraryHere.js');
    const ss = new Map();
    globalThis.window = { __TAURI__: {} };
    globalThis.sessionStorage = { getItem: (k) => (ss.has(k) ? ss.get(k) : null), setItem: (k, v) => ss.set(k, String(v)) };
    try {
        assert.equal(h.libraryHere(), true);
        h.putConversionOff();
        assert.equal(h.libraryHere(), false, 'files only for this run');
        const { conversionNeeded } = await import('../src/conversionPrompt.js');
        assert.equal(await conversionNeeded(libWith(null), { countOldSongs: async () => 5 }), false, 'not asked again in this run');
        ss.clear();
        assert.equal(h.libraryHere(), true, 'the next start has its library and asks again');
    } finally { delete globalThis.window; delete globalThis.sessionStorage; }
});

test('the old library: removable only after a finished conversion with no cloud sync; once removed, undo is refused', async () => {
    const core = await import('../src/storage/libraryConversion.js');
    const { oldLibraryRemovable } = await import('../src/oldLibraryRemoval.js');
    assert.equal(await oldLibraryRemovable(libWith({ state: 'done' }), { syncTarget: null }), true);
    assert.equal(await oldLibraryRemovable(libWith({ state: 'done' }), { syncTarget: 's3' }), false, 'not with cloud sync set up, until the hand-over exists');
    assert.equal(await oldLibraryRemovable(libWith({ state: 'stopped' }), { syncTarget: null }), false);
    assert.equal(await oldLibraryRemovable(libWith(null), { syncTarget: null }), false);
    const kv = kvOf({ state: 'done', planned: [], preexisting: [] });
    assert.equal(await core.markOldLibraryRemoved(kv, 5), true);
    assert.equal((await core.conversionStatus(kv)).oldRemovedAt, 5);
    const store = { list: async () => [] };
    const undo = await core.undoConversion({ store, kv });
    assert.equal(undo.reason, 'old-removed');
});
