// Run with: node --test tests/conversionPrompt.test.mjs
// The conversion at startup (conversionPrompt.js): asked only when the old library has songs and no conversion finished, or one is unfinished;
// "Not now" makes this run files-only (libraryHere.js) and the next start asks again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MANIFEST_KEY } from '../src/storage/libraryConversion.js';

const kvOf = (m) => { const map = new Map(m ? [[MANIFEST_KEY, m]] : []); return { get: async (k) => map.get(k) ?? null, put: async (k, v) => map.set(k, v) }; };
const libWith = (manifest, files = []) => ({ enabled: true, conversionContext: async () => ({ kv: kvOf(manifest), store: { list: async () => files } }) });
const noRemote = { openRemote: async () => null };

test('conversionNeeded: songs and nothing converted asks; none, done or no folder library does not; unfinished asks', async () => {
    const { conversionNeeded } = await import('../src/conversionPrompt.js');
    assert.equal(await conversionNeeded(libWith(null), { ...noRemote, countOldSongs: async () => 12 }), true);
    assert.equal(await conversionNeeded(libWith(null), { ...noRemote, countOldSongs: async () => 0 }), false, 'an empty old library starts in the new one');
    assert.equal(await conversionNeeded(libWith({ state: 'done' }), { ...noRemote, countOldSongs: async () => 12 }), false);
    assert.equal(await conversionNeeded(libWith({ state: 'stopped' }), { ...noRemote, countOldSongs: async () => 12 }), true);
    assert.equal(await conversionNeeded({ enabled: false }, { ...noRemote, countOldSongs: async () => 12 }), false);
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
        assert.equal(await conversionNeeded(libWith(null), { ...noRemote, countOldSongs: async () => 5 }), false, 'not asked again in this run');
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

test('the cloud marker: the prompt offers the download when another device converted and this library is empty; slow or absent cloud means the usual prompt', async () => {
    const { conversionPromptState } = await import('../src/conversionPrompt.js');
    const { createMemoryStore } = await import('../src/storage/memoryStore.js');
    const { writeConversionMarker } = await import('../src/storage/conversionMarker.js');
    const remote = createMemoryStore(); await remote.open({ create: true });
    await writeConversionMarker(remote, { at: 10, device: 'Mac', songs: 7 });
    const withMarker = { openRemote: async () => ({ remote, location: 'drive|x' }) };
    const s1 = await conversionPromptState(libWith(null), { ...withMarker, countOldSongs: async () => 12 });
    assert.deepEqual([s1.kind, s1.marker.device, s1.location], ['download', 'Mac', 'drive|x']);
    const s0 = await conversionPromptState(libWith(null), { ...withMarker, countOldSongs: async () => 0 });
    assert.equal(s0.kind, 'download', 'a new device with no old library downloads too');
    const busy = await conversionPromptState(libWith(null, [{ path: 'A/B/C/song.json' }]), { ...withMarker, countOldSongs: async () => 12 });
    assert.equal(busy.kind, 'download', 'a new library that already has files (brought by a sync, after an undo) is offered the download too, never a conversion on top of it (found in the two-device run)');
    assert.equal(await conversionPromptState(libWith({ state: 'done', source: 'live' }), withMarker), null);
    const own = await conversionPromptState(libWith({ state: 'stopped', source: 'live' }), withMarker);
    assert.equal(own.kind, 'convert', 'an unfinished conversion of this library stays a conversion');
    const resume = await conversionPromptState(libWith({ state: 'stopped', source: 'download', marker: { device: 'Mac' }, location: 'drive|x' }), { openRemote: async () => null });
    assert.deepEqual([resume.kind, resume.remote, resume.marker.device], ['download', null, 'Mac'], 'an unfinished download stays a download, even offline');
    const slow = await conversionPromptState(libWith(null), { openRemote: () => new Promise(() => {}), timeoutMs: 30, countOldSongs: async () => 3 });
    assert.equal(slow.kind, 'convert', 'no answer in time: the usual prompt');
    const broken = await conversionPromptState(libWith(null), { openRemote: async () => { throw new Error('offline'); }, countOldSongs: async () => 3 });
    assert.equal(broken.kind, 'convert');
    const none = await conversionPromptState(libWith(null), { openRemote: async () => ({ remote: createMemoryStore(), location: 'l' }), countOldSongs: async () => 3 });
    assert.equal(none.kind, 'convert', 'no marker: convert');
});
