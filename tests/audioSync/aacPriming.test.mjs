import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAac, withoutPriming, dropStart, decodeAvoidingSlowAac, isAppleWebKit } from '../../src/audioSync/aacPriming.js';
import { PRIMING_CLIP, PRIMING_CLIP_RATE } from '../../src/audioSync/aacPrimingClip.js';

const clip = () => Uint8Array.from(atob(PRIMING_CLIP), (c) => c.charCodeAt(0)).buffer;
const renamed = (data, from, to) => {
    const u8 = new Uint8Array(data.slice(0));
    const at = Buffer.from(u8).indexOf(from);
    u8.set(Buffer.from(to), at);
    return u8.buffer;
};
const buffer = (samples) => ({ numberOfChannels: 1, length: samples.length, sampleRate: PRIMING_CLIP_RATE, getChannelData: () => samples });
const create = ({ length }) => { const samples = new Float32Array(length); return { ...buffer(samples), copyToChannel: (from) => samples.set(from) }; };

test('the priming of an AAC file is read from its edit list; a copy without it leaves the file as it was', () => {
    const data = clip();
    const info = readAac(data);
    assert.equal(info.rate, PRIMING_CLIP_RATE);
    assert.equal(info.priming, 1024);
    const copy = withoutPriming(data, info);
    assert.equal(readAac(copy).priming, 0);
    assert.equal(copy.byteLength, data.byteLength);
    assert.equal(readAac(data).priming, 1024);
});

test('AAC with no edit list, or raw frames, has priming nobody here can cut; other files are not AAC', () => {
    assert.equal(readAac(renamed(clip(), 'edts', 'free')).priming, null);
    assert.equal(readAac(new Uint8Array([0xff, 0xf1, 0x4c, 0x80, ...new Array(20).fill(0)]).buffer).rate, 48000);
    assert.equal(readAac(new Uint8Array([0xff, 0xfb, 0x90, 0x00, ...new Array(20).fill(0)]).buffer), null); // MP3
    assert.equal(readAac(new TextEncoder().encode('RIFF....WAVEfmt ........').buffer), null);
});

test('only Apple WebKit is treated as such', () => {
    const vendor = 'Apple Computer, Inc.';
    assert.equal(isAppleWebKit({ vendor, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)' }), true);
    assert.equal(isAppleWebKit({ vendor, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/140.0' }), true);
    assert.equal(isAppleWebKit({ vendor, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)' }), false);
    assert.equal(isAppleWebKit({ vendor: 'Google Inc.', userAgent: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/158.0' }), false);
});

test('on Apple WebKit at the file\'s own rate the priming is cut here, or the other rate is used when it cannot be; elsewhere the file is decoded as it is', async () => {
    const calls = [];
    const decode = async (bytes, rate) => { calls.push([readAac(bytes).priming, rate]); return buffer(Float32Array.from({ length: 3000 }, (_, i) => i)); };
    const opts = { apple: true, create, matches: async () => true };
    const cut = await decodeAvoidingSlowAac(clip(), 44100, decode, opts);
    assert.equal(cut.length, 3000 - 1024);
    assert.equal(cut.getChannelData(0)[0], 1024);
    await decodeAvoidingSlowAac(clip(), 44100, decode, { ...opts, matches: async () => false });
    await decodeAvoidingSlowAac(renamed(clip(), 'edts', 'free'), 44100, decode, opts);
    await decodeAvoidingSlowAac(clip(), 48000, decode, opts);
    await decodeAvoidingSlowAac(clip(), 44100, decode, { ...opts, apple: false });
    assert.deepEqual(calls, [[0, 44100], [1024, 48000], [null, 48000], [1024, 48000], [1024, 44100]]);
});
