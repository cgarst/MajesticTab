import test from 'node:test';
import assert from 'node:assert/strict';
import { rigPath, syncRigs } from '../src/rig/rigLibrary.js';

function store() {
    const files = new Map();
    let n = 0;
    return {
        files,
        list: async (p) => [...files.keys()].filter((k) => k.startsWith(p)).map((path) => ({ path })),
        stat: async (p) => (files.has(p) ? { version: files.get(p).version } : null),
        read: async (p) => files.get(p).data,
        write: async (p, data) => { files.set(p, { data, version: ++n }); },
        delete: async (p) => { files.delete(p); },
    };
}
const io = {
    toBytes: async (r) => JSON.stringify({ name: r.name, presets: r.presets }),
    fromBytes: async (b) => JSON.parse(b),
    isFactory: (r) => r.name === 'My rig',
    isSample: (r) => r.name === 'Sample',
};
const rig = (id, name, gate = 0) => ({ id, name, presets: [{ gate }] });

/** A device: its rigs and what it last saw, run against the library. */
function device(lib, rigs) {
    const d = { rigs, known: {} };
    d.sync = async () => {
        const out = await syncRigs(lib, d.rigs, d.known, io);
        d.rigs = d.rigs.filter((r) => !out.removed.includes(r.id));
        for (const r of out.changed) d.rigs = [...d.rigs.filter((x) => x.id !== r.id), r];
        d.known = out.known;
        return d.rigs.map((r) => `${r.id}:${r.name}:${r.presets[0].gate}`).sort();
    };
    return d;
}

test('rigs reach a second device, and a save, a rename and a delete follow', async () => {
    const lib = store();
    const a = device(lib, [rig('a', 'Live')]);
    const b = device(lib, [rig('x', 'My rig')]);
    await a.sync();
    assert.ok(lib.files.has(rigPath('a')));
    assert.deepEqual(await b.sync(), ['a:Live:0']); // the untouched starting rig gives way
    a.rigs = [rig('a', 'Studio', 5)];
    await a.sync();
    assert.deepEqual(await b.sync(), ['a:Studio:5']);
    b.rigs.push(rig('b', 'Home'));
    await b.sync();
    assert.deepEqual(await a.sync(), ['a:Studio:5', 'b:Home:0']);
    a.rigs = a.rigs.filter((r) => r.id !== 'a');
    await a.sync();
    assert.equal(lib.files.has(rigPath('a')), false);
    assert.deepEqual(await b.sync(), ['b:Home:0']);
});

test('a file that cannot be read is left alone, and nothing is lost over it', async () => {
    const lib = store();
    const a = device(lib, [rig('a', 'Live')]);
    await a.sync();
    lib.files.set(rigPath('a'), { data: 'not a rig', version: 99 });
    assert.deepEqual(await a.sync(), ['a:Live:0']);
    assert.equal(lib.files.get(rigPath('a')).data, 'not a rig');
});

test('the starting rig is not written until it is changed', async () => {
    const lib = store();
    const a = device(lib, [rig('a', 'My rig')]);
    assert.deepEqual(await a.sync(), ['a:My rig:0']);
    assert.equal(lib.files.size, 0);
});

test('an untouched sample rig stays on the device beside the library, and is written once changed', async () => {
    const lib = store();
    await device(lib, [rig('a', 'Live')]).sync();
    const b = device(lib, [rig('sample-rock', 'Sample')]);
    assert.deepEqual(await b.sync(), ['a:Live:0', 'sample-rock:Sample:0']);
    assert.equal(lib.files.has(rigPath('sample-rock')), false);
    b.rigs = b.rigs.map((r) => (r.id === 'sample-rock' ? rig('sample-rock', 'Mine') : r));
    await b.sync();
    assert.ok(lib.files.has(rigPath('sample-rock')));
});
