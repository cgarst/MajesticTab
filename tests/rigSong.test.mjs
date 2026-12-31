// A song's rig in the real folder library: it is not an unmapped file, it goes into the song's pack, and it can be left out.
import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestFolderLibrary, inExportApp } from './storage/nativeReadHarness.mjs';
import { openMpak, bytesSource } from '../src/mpak/pack.js';
import { createFakeIndexedDb } from './storage/fakeIndexedDb.mjs';
import { createIndexedDbStore } from '../src/storage/indexedDbStore.js';
import { writeRigFile, bundleOfRig } from '../src/rig/rigFile.js';

const u8 = (s) => new TextEncoder().encode(s);
const preset = (name, nam = '') => ({ name, nam, gate_db: -60, input_db: 0, level_db: 0, pre: [], post: [] });
const SONG = 'Band/Album/Tune';

test('a saved rig is read back, exported with the song, and removed', async () => {
    const fake = createFakeIndexedDb();
    const s = createIndexedDbStore(fake);
    await s.open({ create: true });
    await s.write(`${SONG}/Tune.gp5`, u8('a score'));
    s.close();
    const lib = createTestFolderLibrary({ storage: { getItem: () => null }, ...fake, readPack: async () => { throw new Error('no pack'); } });
    await lib.refresh();

    const rig = { id: 'r1', name: 'Live', presets: [preset('Clean', 'a.nam'), preset('Rhythm'), preset('Lead')] };
    await lib.writeSongRig(SONG, await writeRigFile(await bundleOfRig(rig, async () => u8('capture'))));
    await lib.refresh();
    assert.equal((await lib.songRig(SONG)).rigs[0].name, 'Live');
    assert.deepEqual(lib.getSong(SONG).unmapped.other, []);

    const exported = (options) => inExportApp(async () => (await openMpak(bytesSource(new Uint8Array(await (await lib.exportMpak(SONG, options)).blob.arrayBuffer())))).manifest);
    assert.equal((await exported()).rigs[0].tones[0].amp.path, 'rig/a.nam');
    assert.equal((await exported({ rig: false })).rigs, undefined);

    await lib.writeSongRig(SONG, null);
    assert.equal(await lib.songRig(SONG), null);
});
