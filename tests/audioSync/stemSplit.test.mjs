// Run with: node --test tests/audioSync/stemSplit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { PARTS, atRate, interleave, splittable, splitRecording, audioMessage, progressReporter, importModel } from '../../src/audioSync/stemSplit.js';
import { listRecordingMeta, setRecordingMeta } from '../../src/audioSync/recordingMeta.js';

const memory = () => {
    const map = new Map();
    return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
};

const SONG = 'artist - title';
const FILE = { id: 'mix', name: 'Take.flac', durationMs: 1000 };

/** A native side and stores that remember what they were asked to do. `levels` gives a stem's loudness. */
function fake({ levels = {}, fail = {}, storage = memory() } = {}) {
    const log = { calls: [], saved: [], unlinked: [], sent: 0 };
    const env = {
        invoke: async (command, args) => {
            log.calls.push(command);
            if (fail[command]) throw fail[command];
            if (command === 'stem_split_append') log.sent += args.byteLength;
            if (command === 'stem_split_run') return { device: 'cpu', frames: 2, gain: 0.5, stems: PARTS.map((p) => ({ name: p.source, levelDb: levels[p.source] ?? -20 })) };
            if (command === 'stem_split_read') return Float32Array.of(1, -1, 0.5, 0).buffer;
            return null;
        },
        listen: async () => () => { log.stopped = true; },
        decode: async () => ({ frames: 600000, left: new Float32Array(600000), right: new Float32Array(600000) }),
        encode: async (read, length) => { (log.heard ||= []).push([...await read(0, length)]); return new Uint8Array([1, 2, 3]); },
        getFile: async () => ({ data: new Uint8Array([0]).buffer }),
        save: async (file) => {
            if (fail.save && log.saved.length === 2) throw fail.save;
            log.saved.push(file);
            return { id: `stem${log.saved.length}`, name: file.name };
        },
        unlink: async (id) => { log.unlinked.push(id); },
        setMeta: (songKey, media, meta) => setRecordingMeta(songKey, media, meta, storage),
    };
    return { env, log, storage };
}

test('audio at another rate is resampled before it is split, and audio at the right rate is left alone', async () => {
    const right = { sampleRate: 44100, length: 44100 };
    assert.equal(await atRate(right, 44100, null), right);
    let made;
    class Offline {
        constructor(channels, length, sampleRate) { made = { channels, length, sampleRate }; this.destination = {}; }
        createBufferSource() { return { connect() {}, start() {} }; }
        async startRendering() { return made; }
    }
    // 48 kHz samples read as 44.1 kHz ones would be 8% slow
    assert.deepEqual(await atRate({ sampleRate: 48000, length: 96000 }, 44100, Offline), { channels: 2, length: 88200, sampleRate: 44100 });
});

test('interleave pairs the two channels', () => {
    assert.deepEqual([...interleave(Float32Array.of(1, 2, 3), Float32Array.of(4, 5, 6), 1, 2)], [2, 5, 3, 6]);
});

test('a split sends the whole recording and saves a set of stems that names its mix', async () => {
    const { env, log, storage } = fake({ levels: { piano: -90 } });
    const done = await splitRecording(SONG, FILE, {}, env);
    assert.equal(log.sent, 600000 * 8);
    assert.equal(done.count, 5);
    // The length is the audio's own: nothing is decoded again to find it
    assert.equal(log.saved[0].durationMs, 0);
    // Each stem is encoded with the gain they share
    assert.deepEqual(log.heard[0], [0.5, -0.5, 0.25, 0]);
    assert.deepEqual(done.left, ['Keys']);
    assert.deepEqual(log.saved.map((f) => f.name), ['Take - Guitar.m4a', 'Take - Bass.m4a', 'Take - Drums.m4a', 'Take - Vocals.m4a', 'Take - Other.m4a']);
    const meta = listRecordingMeta(SONG, storage);
    const lead = meta.local_stem1;
    assert.equal(lead.label, 'All stems');
    assert.equal(lead.splitFrom, 'local_mix');
    assert.equal(lead.stemsComplete, true);
    assert.deepEqual(lead.stems.map((s) => s.instrument), ['guitar', 'bass', 'drums', 'vocals', 'other']);
    assert.equal(meta.local_stem2.stemOf, 'local_stem1');
    assert.equal(log.calls.at(-1), 'stem_split_end');
    assert.ok(log.stopped);
    // Neither the mix nor a part of the set is offered for splitting again
    assert.equal(splittable(SONG, 'mix', storage), false);
    assert.equal(splittable(SONG, 'stem1', storage), false);
    assert.equal(splittable(SONG, 'stem2', storage), false);
    assert.equal(splittable(SONG, 'another', storage), true);
});

test('a failure while saving keeps nothing', async () => {
    const { env, log, storage } = fake({ fail: { save: new Error('no room') } });
    await assert.rejects(splitRecording(SONG, FILE, {}, env), /no room/);
    assert.deepEqual(log.unlinked, ['stem1', 'stem2']);
    assert.deepEqual(listRecordingMeta(SONG, storage), {});
    assert.equal(log.calls.at(-1), 'stem_split_end');
});

test('what the native side says is reported, and its cancellation is a cancellation', async () => {
    await assert.rejects(splitRecording(SONG, FILE, {}, fake({ fail: { stem_split_run: 'Not enough memory' } }).env), { message: 'Not enough memory' });
    await assert.rejects(splitRecording(SONG, FILE, {}, fake({ fail: { stem_split_run: 'cancelled' } }).env), { name: 'AbortError' });
});

test('cancelling tells the native side and saves nothing', async () => {
    const { env, log } = fake();
    const controller = new AbortController();
    await assert.rejects(splitRecording(SONG, FILE, { signal: controller.signal, onProgress: (phase) => { if (log.sent) controller.abort(); } }, env), { name: 'AbortError' });
    assert.ok(log.calls.includes('stem_split_cancel'));
    assert.ok(!log.calls.includes('stem_split_run'));
    assert.deepEqual(log.saved, []);
});

test('audio goes to the app as bytes, and as base64 on Android', () => {
    const bytes = Uint8Array.from({ length: 70000 }, (_, i) => i % 251);
    assert.equal(audioMessage(bytes, false), bytes);
    assert.deepEqual(new Uint8Array(Buffer.from(audioMessage(bytes, true).base64, 'base64')), bytes);
});

test('the progress stays "Getting ready" until a stretch of the song is done, and keeps no room for a download there is none of', () => {
    const seen = [];
    const report = progressReporter((phase, _percent, overall) => seen.push([phase, overall]));
    report('read', 100);
    report('prepare', 0);
    report('split', 0);
    report('split', 50);
    assert.deepEqual(seen, [['read', 5], ['prepare', 5], ['split', 45]]);
    seen.length = 0;
    report('model', 100);
    report('prepare', 0);
    assert.deepEqual(seen, [['model', 15], ['prepare', 15]]);
});

test('a model file is sent in pieces and then checked under its name', async () => {
    const calls = [];
    const size = (1 << 21) + 3;
    const file = new File([new Uint8Array(size)], 'mine.onnx');
    let sent = 0;
    await importModel(file, async (command, args) => {
        calls.push(command);
        if (command === 'stem_split_model_append') sent += args.byteLength;
        if (command === 'stem_split_model_finish') assert.equal(args.name, 'mine.onnx');
    });
    assert.equal(sent, size);
    assert.deepEqual(calls, ['stem_split_model_begin', 'stem_split_model_append', 'stem_split_model_append', 'stem_split_model_finish']);
});

test('the memory warning: the size of a small device, rounded up, else low free memory, else nothing', async () => {
    const { lowMemoryWarning } = await import('../../src/audioSync/stemSplit.js');
    const gib = (n) => n * 2 ** 30;
    assert.equal(lowMemoryWarning({ totalMemory: gib(3.83), lowMemory: true }), 'This device has 4 GB of memory (8 GB recommended), so the split may fail.');
    assert.equal(lowMemoryWarning({ totalMemory: gib(5.5), graphics: 'phone' }), 'This device has 6 GB of memory (8 GB recommended), so MajesticTab may close during the split.');
    assert.equal(lowMemoryWarning({ totalMemory: gib(7.4), lowMemory: true }), 'Memory is low, so the split may fail. Closing other apps can help.');
    assert.equal(lowMemoryWarning({ totalMemory: gib(8) }), '');
    assert.equal(lowMemoryWarning({}), '');
});
