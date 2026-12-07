// Run with: node --test tests/oldLayoutRemoval.test.mjs
// "Remove the old library from <location>" (storage/oldLayoutRemoval.js): offered only when the preconditions hold; store.json is raised to
// format 2 and read back before anything goes; packs/, blobs/, manifests/, library.json, tombstones.json, profile.json and soundfonts/ go,
// store.json, classtab/ and the folder layout stay. An older device's pack sync (the same code as v1.2.10, see the repro in MajesticTab-local)
// then stops before planning and deletes no record, after a full removal and after an interrupted one; running it again finishes it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/storage/memoryStore.js';
import { oldLayoutRemovable, removeOldLayout } from '../src/storage/oldLayoutRemoval.js';
import { writeConversionMarker } from '../src/storage/conversionMarker.js';
import { writeStoreInfo, readStoreInfo, StoreTooNewError } from '../src/storage/storeInfo.js';

const enc = new TextEncoder();
const mem = async () => { const s = createMemoryStore(); await s.open({ create: true }); return s; };

/** A location with the old layout (as v1.2.10 and earlier wrote it), the converted tree, a SoundFont in both places, a classtab archive and the marker. */
async function location({ fontMoved = true } = {}) {
    const remote = await mem();
    await writeStoreInfo(remote, { appVersion: '1.2.10' });
    for (let i = 0; i < 3; i++) {
        await remote.write(`packs/pk${i}/manifest.json`, enc.encode('{}'));
        await remote.write(`packs/pk${i}/audio/take.mp3`, new Uint8Array(50));
    }
    await remote.write('library.json', enc.encode('{}'));
    await remote.write('profile.json', enc.encode('{}'));
    await remote.write('soundfonts/sf1', new Uint8Array(400));
    if (fontMoved) await remote.write('_library/soundfonts/sf1.sf2', new Uint8Array(400));
    await remote.write('classtab/archive', new Uint8Array(9));
    for (let i = 0; i < 3; i++) await remote.write(`A/Album/Song ${i}/song.json`, enc.encode('{}'));
    await writeConversionMarker(remote, { at: 1, device: 'a Mac', songs: 3 });
    return { remote };
}
const done = { state: 'done', source: 'live' };
const synced = { files: { 'A/Album/Song 0/song.json': { l: 'v', r: 'v' } } };
const paths = async (s) => (await s.list('')).map((e) => e.path).sort();

test('offered only when the preconditions hold', async () => {
    const { remote } = await location();
    assert.equal((await oldLayoutRemovable({ remote, manifest: done, baseline: synced })).ok, true);
    assert.equal((await oldLayoutRemovable({ remote, manifest: null, baseline: synced })).reason, 'not-converted-here');
    assert.equal((await oldLayoutRemovable({ remote, manifest: { state: 'stopped' }, baseline: synced })).reason, 'not-converted-here');
    assert.equal((await oldLayoutRemovable({ remote, manifest: { state: 'done', source: 'download' }, baseline: synced })).ok, true, 'a device that downloaded may too');
    assert.equal((await oldLayoutRemovable({ remote, manifest: done, baseline: null })).reason, 'not-synced-here');
    const { remote: r2 } = await location({ fontMoved: false });
    assert.equal((await oldLayoutRemovable({ remote: r2, manifest: done, baseline: synced })).reason, 'soundfont-not-moved', 'every old SoundFont must be in _library/soundfonts first');
    const { remote: r3 } = await location();
    await r3.delete('_library/conversion.json');
    assert.equal((await oldLayoutRemovable({ remote: r3, manifest: done, baseline: synced })).reason, 'no-marker');
    const { remote: r4 } = await location();
    await r4.delete('A/Album/Song 2/song.json');
    assert.equal((await oldLayoutRemovable({ remote: r4, manifest: done, baseline: synced })).reason, 'songs-missing');
    // the marker counts songs and books (folderLibrary.listSongs): a book folder's book.json makes up its count
    const { remote: r5 } = await location();
    const m5 = JSON.parse(new TextDecoder().decode(await r5.read('_library/conversion.json')));
    const st5 = await r5.stat('_library/conversion.json');
    await r5.write('_library/conversion.json', new TextEncoder().encode(JSON.stringify({ ...m5, songs: m5.songs + 1 })), { ifVersion: st5.version });
    assert.equal((await oldLayoutRemovable({ remote: r5, manifest: done, baseline: synced })).reason, 'songs-missing', 'one more in the marker than in the cloud');
    await r5.write('A/Album/Books/Book/book.json', new TextEncoder().encode('{}'), { ifVersion: null });
    assert.equal((await oldLayoutRemovable({ remote: r5, manifest: done, baseline: synced })).ok, true, 'the book makes up the count');
});

test('the removal raises store.json first, removes the old layout, keeps store.json, classtab/ and the folder layout; an older device then stops', async () => {
    const { remote } = await location();
    const order = [];
    const spy = Object.assign(Object.create(remote), { write: (p, b, o) => { order.push(['write', p]); return remote.write(p, b, o); }, delete: (p, o) => { order.push(['delete', p]); return remote.delete(p, o); } });
    const out = await removeOldLayout({ remote: spy, appVersion: '1.3.0' });
    assert.equal(out.ok, true);
    assert.equal(out.formatRaised, true);
    assert.deepEqual(order[0], ['write', 'store.json'], 'the stop comes first');
    assert.deepEqual(await paths(remote), ['A/Album/Song 0/song.json', 'A/Album/Song 1/song.json', 'A/Album/Song 2/song.json', '_library/conversion.json', '_library/soundfonts/sf1.sf2', 'classtab/archive', 'store.json']);
    await assert.rejects(readStoreInfo(remote), StoreTooNewError);
});

test('an interrupted removal leaves older devices stopped; running it again finishes it', async () => {
    const { remote } = await location();
    let n = 0;
    const first = await removeOldLayout({ remote, appVersion: '1.3.0', shouldStop: () => n++ >= 2 });
    assert.equal(first.stopped, true);
    assert.ok(first.left > 0);
    await assert.rejects(readStoreInfo(remote), StoreTooNewError);
    const again = await removeOldLayout({ remote, appVersion: '1.3.0' });
    assert.deepEqual([again.ok, again.formatRaised, again.left], [true, false, 0], 'resumed; the format was already raised');
    assert.equal((await oldLayoutRemovable({ remote, manifest: done, baseline: synced })).reason, 'nothing-left');
});

test('wiring: the Settings row in Cloud sync is hidden until the preconditions hold, and the run goes through the guarded removal', async () => {
    const fs = await import('node:fs');
    const set = fs.readFileSync(new URL('../src/utils/settingsPage.js', import.meta.url), 'utf8');
    assert.match(set, /oldLayoutTask\[0\]\.hidden = true;/);
    assert.match(set, /const st = await m\.oldLayoutStatus\(\); if \(st\.ok\) oldLayoutTask\[0\]\.hidden = false;/);
    const ui = fs.readFileSync(new URL('../src/oldLayoutRemovalUi.js', import.meta.url), 'utf8');
    assert.match(ui, /holdSync\(\(\) => removeOldLayout\(\{/);
    assert.match(ui, /Devices with an older version of MajesticTab stop syncing with this location until they\\?'re updated\./);
});
