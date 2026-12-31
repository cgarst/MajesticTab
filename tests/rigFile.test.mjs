import './helpers/packWasm.mjs';   // builds and loads the .mpak code
import test from 'node:test';
import assert from 'node:assert/strict';
import { bundleOfRig, writeRigFile, readRigFile, readSongRig, fromSpecRig, addToPack, toneChangesOf, withToneChanges } from '../src/rig/rigFile.js';
import { buildMpak, concatParts } from '../src/mpak/pack.js';
import { sha256 } from '../src/utils/sha256.js';

const preset = (name, over = {}) => ({ name, nam: '', gate_db: -60, input_db: 0, level_db: 0, pre: [], post: [], ...over });
const rig = {
    id: 'r1', name: 'Live', presets: [
        preset('Clean', { nam: 'a.nam', post: [{ type: 'ping_pong', on: false, time_ms: 500, feedback: 0.4, mix: 0.3 }] }),
        preset('Rhythm', { nam: 'a.nam', input_db: 3, pre: [{ type: 'compressor', on: true, threshold_db: -30, ratio: 4, attack_ms: 10, release_ms: 100, makeup_db: 0 }] }),
        preset('Lead'),
    ],
};
const captures = async () => new TextEncoder().encode('capture a');
const blank = [preset('Clean'), preset('Rhythm'), preset('Lead')];

test('a rig file gives back the rig, with one capture for the two presets that share it', async () => {
    const bundle = await bundleOfRig(rig, captures);
    assert.equal(bundle.captures.size, 1);
    assert.equal(bundle.rigs[0].tones[0].post[0].type, 'pingPong');
    const read = await readRigFile(await writeRigFile(bundle));
    const back = fromSpecRig(read.rigs[0], (path) => path.slice(4), blank);
    assert.deepEqual(back, { name: 'Live', presets: rig.presets });
    assert.equal(new TextDecoder().decode(read.captures.get('rig/a.nam')), 'capture a');
});

test('what the app does not have is skipped and said, and a missing role takes the blank preset', () => {
    const skipped = [];
    const out = fromSpecRig({ name: 'Theirs', tones: [{ role: 'lead', pre: [{ type: 'reverb' }, { type: 'octaver' }], post: [{ type: 'delay', params: { leftMs: 99999 } }] }] }, () => '', blank, skipped);
    assert.deepEqual(skipped, ['reverb', 'octaver']);
    assert.equal(out.presets[2].post[0].left_ms, 1500);
    assert.deepEqual(out.presets[0], blank[0]);
});

test('tone changes round trip through a map', () => {
    const changes = toneChangesOf([0, 0, 1, 1, 2]);
    assert.deepEqual(changes, [{ bar: 0, role: 'clean' }, { bar: 2, role: 'rhythm' }, { bar: 4, role: 'lead' }]);
    const map = [0, 0, 0, 0, 0].map((slot) => ({ slot, why: 'guess' }));
    assert.deepEqual(withToneChanges(map, changes).map((b) => b.slot), [0, 0, 1, 1, 2]);
});

test('a song has its own rig file first, else what its pack carries', async () => {
    const score = new TextEncoder().encode('score');
    const sha = await sha256(score);
    const manifest = { format: 'mpak', version: 1, scores: [{ id: 'main', path: 'score/a.gp5', format: 'gp5', sha256: sha }] };
    const files = new Map([['score/a.gp5', score]]);
    addToPack(manifest, files, await bundleOfRig(rig, captures, { tones: [{ scoreSha256: sha, changes: toneChangesOf([1, 2]) }] }));
    const stored = new Map([['A/B/song.mpak', concatParts((await buildMpak(manifest, files)).parts)]]);
    const store = {
        stat: async (p) => (stored.has(p) ? { path: p } : null),
        read: async (p) => stored.get(p),
        list: async (prefix) => [...stored.keys()].filter((p) => p.startsWith(prefix)).map((path) => ({ path })),
    };
    const fromPack = await readSongRig(store, { path: 'A/B' });
    assert.equal(fromPack.source, 'pack');
    assert.equal(fromPack.rigs[0].name, 'Live');
    assert.equal(fromPack.tones[0].changes[1].role, 'lead');
    stored.set('A/B/rig.mrig', await writeRigFile({ rigs: [], captures: new Map(), tones: [] }));
    const own = await readSongRig(store, { path: 'A/B' });
    assert.equal(own.source, 'saved');
    assert.deepEqual(own.rigs, []);
});
