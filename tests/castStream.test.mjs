import test from 'node:test';
import assert from 'node:assert/strict';
import { aacConfig, buildSegment } from '../src/cast/castFmp4.js';
import { feedSegments } from '../src/cast/castFeed.js';

const u32 = (b, at) => new DataView(b.buffer, b.byteOffset).getUint32(at);
const type = (b, at) => String.fromCharCode(...b.subarray(at + 4, at + 8));

function children(b, start, end) {
    const out = [];
    for (let at = start; at < end; at += u32(b, at)) out.push({ type: type(b, at), start: at, end: at + u32(b, at) });
    return out;
}

test('a media segment is a moof that points into its mdat and says where in the song it is', () => {
    const tracks = { video: { id: 1 }, audio: { id: 2 } };
    const v = [0, 1, 2].map((i) => ({ data: new Uint8Array([10 + i, 20 + i, 30 + i, 40 + i]), key: i === 0, duration: 1920 }));
    const a = [0, 1].map((i) => ({ data: new Uint8Array([100 + i, 101 + i]), key: true, duration: 1024 }));
    const seg = buildSegment(tracks, 4, { base: 5760, samples: v }, { base: 300 * 1024, samples: a });
    const [moof, mdat] = children(seg, 0, seg.length);
    assert.equal(moof.type, 'moof');
    assert.equal(mdat.type, 'mdat');
    assert.equal(mdat.end, seg.length);
    const trafs = children(seg, moof.start + 8, moof.end).filter((b) => b.type === 'traf');
    assert.equal(trafs.length, 2);
    const read = (traf) => {
        const kids = children(seg, traf.start + 8, traf.end);
        const tfdt = kids.find((k) => k.type === 'tfdt');
        const trun = kids.find((k) => k.type === 'trun');
        return {
            id: u32(seg, kids.find((k) => k.type === 'tfhd').start + 12),
            base: u32(seg, tfdt.start + 16),
            count: u32(seg, trun.start + 12),
            offset: u32(seg, trun.start + 16),
        };
    };
    const video = read(trafs[0]);
    const audio = read(trafs[1]);
    assert.deepEqual([video.id, video.base, video.count], [1, 5760, 3]);
    assert.deepEqual([audio.id, audio.base, audio.count], [2, 300 * 1024, 2]);
    // The offsets are from the start of the moof: the video's samples first, then the audio's
    assert.equal(seg[video.offset], 10);
    assert.equal(seg[audio.offset], 100);
    assert.equal(audio.offset - video.offset, 12);
    assert.equal(video.offset, mdat.start + 8);
});

const settle = () => new Promise((r) => setTimeout(r, 5));

test('the feeder draws what the TV asks for, newest first, then a few ahead', async () => {
    const drawn = [];
    const sent = [];
    const feed = feedSegments(
        { count: 30, init: async () => 'I', segment: async (n) => { drawn.push(n); return `S${n}`; } },
        { put: async (key) => { sent.push(key); }, onError: (e) => { throw e; } },
    );
    feed.want('init');
    feed.want('seg0');
    await settle();
    assert.deepEqual(sent.slice(0, 2).sort(), ['init', 'seg0']);
    // The ones ahead of the newest ask follow it
    assert.ok(sent.includes('seg1') && sent.includes('seg8'));
    assert.ok(!sent.includes('seg9'));
    feed.want('seg27');   // a seek, near the end
    await settle();
    assert.ok(sent.includes('seg27') && sent.includes('seg28') && sent.includes('seg29'));
    assert.ok(!sent.includes('seg30'));
    feed.stop();
});

test('a piece drawn for the sound that was replaced is thrown away', async () => {
    const sent = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const feed = feedSegments(
        { count: 3, init: async () => 'I', segment: async (n) => { await gate; return `S${n}`; } },
        { put: async (key) => { sent.push(key); }, onError: (e) => { throw e; } },
    );
    feed.want('seg1');
    await settle();
    feed.reset();
    release();
    await settle();
    assert.ok(!sent.includes('seg1'), 'the old piece was not handed over');
    feed.stop();
});

test('the AAC config is taken out of the ES descriptor WebKit wraps it in', () => {
    const webkit = Uint8Array.from(Buffer.from(
        '03808080220000000480808014401400180000000000000000000580808002119006808080010' + '2', 'hex'));
    assert.deepEqual([...aacConfig(webkit)], [0x11, 0x90]);
    assert.deepEqual([...aacConfig(Uint8Array.from([0x11, 0x90]))], [0x11, 0x90]);
});
