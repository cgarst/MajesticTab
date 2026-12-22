// Casting through a server container: what the page sends and how it takes the server's word.
import test from 'node:test';
import assert from 'node:assert/strict';

const sent = [];
let answers = [];
globalThis.window = {
    addEventListener() {},
    __MT_REMOTE__: {
        tv: {
            find: async () => [],
            events: async () => answers.shift() ?? { mine: true, wanted: [], status: null },
            ask: async (what, body) => { sent.push([what, body]); },
            put: async (cast, key) => { sent.push(['put', { cast, key }]); },
            leave() {},
        },
    },
};
const server = await import('../src/cast/castServer.js');
const settle = () => new Promise((resolve) => setTimeout(resolve, 700));

test('the pieces the TV wants are asked of the page, and each status is taken once', async () => {
    const wanted = [];
    const statuses = [];
    await server.onSegment((key) => wanted.push(key));
    await server.onStatus((status) => statuses.push(status.state));
    const playing = { said: 1, state: 'playing', time: 1 };
    answers = [{ mine: true, wanted: ['init', 'seg0'], status: playing }, { mine: true, wanted: [], status: playing }];
    await server.start({ id: 'tv1' }, 10, 2, { title: 'T', artist: 'A' });
    await settle();
    assert.deepEqual(wanted, ['init', 'seg0']);
    assert.deepEqual(statuses, ['playing']);
    const [what, body] = sent[0];
    assert.equal(what, 'start');
    assert.deepEqual([body.id, body.duration, body.segment, body.title], ['tv1', 10, 2, 'T']);

    await server.put('seg0', new Uint8Array(1));
    await server.stop();
    assert.deepEqual(sent.slice(1), [['put', { cast: body.cast, key: 'seg0' }], ['stop', { cast: body.cast }]]);
    // Nothing more goes out for a cast that is over
    await server.put('seg1', new Uint8Array(1));
    await server.stop();
    assert.equal(sent.length, 3);
});
