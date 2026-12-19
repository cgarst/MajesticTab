import test from 'node:test';
import assert from 'node:assert/strict';

// A stand-in for the webview: a video element with the WebKit picker, and Tauri's invoke.
class Video extends EventTarget {
    constructor() { super(); this.style = {}; this.webkitCurrentPlaybackTargetIsWireless = false; this.picked = 0; this.paused = true; }
    setAttribute() {}
    removeAttribute(name) { if (name === 'src') this.src = ''; }
    load() {}
    pause() { this.paused = true; }
    remove() { this.removed = true; }
    async play() { this.paused = false; }
    webkitShowPlaybackTargetPicker() { this.picked += 1; }
}
const made = [];
globalThis.HTMLVideoElement = Video;
globalThis.document = { createElement: () => { const v = new Video(); made.push(v); return v; }, body: { appendChild() {} } };
globalThis.URL.createObjectURL = () => 'blob:silent';
globalThis.window = globalThis;
const calls = [];
globalThis.__TAURI__ = { core: { invoke: async (command, args) => { calls.push([command, args]); return 'http://host/token/master.m3u8?v=1'; } } };

const { airplaySupported, prepareAirPlay, chooseAirPlay, startAirPlay, stopAirPlay, onAirPlayStatus, airplayLog } = await import('../src/cast/castAirPlay.js');

test('AirPlay is offered only where the webview has the picker', () => {
    assert.equal(airplaySupported(), true);
});

test('the element has a source before the picker opens, and the choice resolves when the target turns wireless', async () => {
    prepareAirPlay();
    const v = made[0];
    assert.equal(v.src, 'blob:silent');
    const chosen = chooseAirPlay(1000);
    assert.equal(v.picked, 1);
    v.webkitCurrentPlaybackTargetIsWireless = true;
    v.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
    await chosen;
});

test('a choice nobody makes ends as an abort, not an error toast', async () => {
    await stopAirPlay();
    prepareAirPlay();
    await assert.rejects(chooseAirPlay(20), { name: 'AbortError' });
});

test('starting serves the stream, loads the master playlist and reports playing', async () => {
    await stopAirPlay();
    prepareAirPlay();
    const seen = [];
    onAirPlayStatus((s) => seen.push(s.state));
    await startAirPlay(20, 6.4, { width: 1920, height: 1080, codecs: 'avc1.640028,mp4a.40.2', bandwidth: 4160000 });
    const v = made.at(-1);
    assert.equal(calls.at(-1)[0], 'airplay_serve');
    assert.equal(v.src, 'http://host/token/master.m3u8?v=1');
    v.dispatchEvent(new Event('playing'));
    assert.deepEqual(seen, ['loading', 'playing']);
    assert.ok(airplayLog().some((l) => l.includes('video playing')));
});

test('a target that flips off and on during a reload is not lost, one that stays off is', async (t) => {
    await stopAirPlay();
    prepareAirPlay();
    await startAirPlay(20, 6.4, { width: 1920, height: 1080, codecs: 'x', bandwidth: 1 });
    const v = made.at(-1);
    const seen = [];
    onAirPlayStatus((s) => seen.push(s.state));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const flip = (wireless) => { v.webkitCurrentPlaybackTargetIsWireless = wireless; v.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged')); };
    flip(false);
    t.mock.timers.tick(2000);
    flip(true);
    t.mock.timers.tick(10000);
    assert.equal(seen.includes('lost'), false);
    flip(false);
    t.mock.timers.tick(10000);
    assert.equal(seen.includes('lost'), true);
    t.mock.timers.reset();
});

test('stopping drops the element and its source', async () => {
    const v = made.at(-1);
    await stopAirPlay();
    assert.equal(v.removed, true);
    assert.equal(v.src, '');
});
