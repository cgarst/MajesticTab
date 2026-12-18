// Run with: node --test tests/mediaControlsIos.test.mjs
// src/utils/mediaControls.js on an iPhone: what holds the lock-screen entry for the synth and for a recording.
import test from 'node:test';
import assert from 'node:assert/strict';

const attrs = new Map();
const silent = {
    paused: true, muted: false, loop: false, style: {}, error: null, ended: false,
    setAttribute(k, v) { attrs.set(k, v); }, getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute(k) { attrs.delete(k); }, addEventListener() {}, remove() {}, load() {},
    play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; },
    set src(v) { attrs.set('src', v); },
};
const handlers = {};
const mediaSession = {
    metadata: null, playbackState: 'none', positions: [],
    setActionHandler: (name, fn) => { handlers[name] = fn; },
    setPositionState(p) { this.positions.push(p); },
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.document = { hidden: false, addEventListener() {}, body: { appendChild() {} }, createElement: () => silent, getElementById: () => null };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5, mediaSession, audioSession: { type: 'auto' } } });
class FakeMediaElement {
    paused = true;
    currentTime = 0;
    playbackRate = 1;
    readyState = 4;
    attributes = new Map();
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    setAttribute(k, v) { this.attributes.set(k, v); }
    removeAttribute(k) { this.attributes.delete(k); }
    load() {}
    addEventListener() {}
}
globalThis.HTMLMediaElement = FakeMediaElement;
globalThis.Element = { prototype: { removeAttribute(k) { this.attributes.delete(k); } } };
globalThis.MediaMetadata = class { constructor(o) { Object.assign(this, o); } };

const audio = await import('../src/utils/iosAudioUnlock.js');
const lock = await import('../src/utils/mediaControls.js');
audio.initIOSAudioUnlock();
lock.initMediaControls();

const pressed = [];
lock.registerSoundControls('synth', { play: () => pressed.push('synth play'), pause: () => pressed.push('synth pause') });
let recordingActive = false;
lock.registerSoundControls('recording', { isActive: () => recordingActive, play: () => pressed.push('rec play'), pause: () => pressed.push('rec pause') });

test('nothing that happens before a sound starts takes the playback session or shows an entry', async () => {
    await audio.recoverAudioContexts(0);
    audio.resetIOSAudioSession();
    lock.showPaused('synth');
    assert.equal(navigator.audioSession.type, 'auto');
    assert.equal(mediaSession.playbackState, 'none');
});

test('the synth is held by the silent element, and a pause pauses it so the controls offer Play', () => {
    lock.showPlaying('synth');
    assert.equal(silent.paused, false);
    assert.equal(mediaSession.playbackState, 'playing');
    lock.showPaused('synth');
    assert.equal(mediaSession.playbackState, 'paused');
    assert.equal(silent.paused, true, 'playing, it would make the Play button press Pause');
    assert.ok(silent.getAttribute('src'), 'the source keeps the entry');
    lock.releaseMediaEntry();
    assert.equal(silent.getAttribute('src'), null);
    assert.equal(mediaSession.playbackState, 'none');
});

test('a recording that plays through an element is held by it: the silent one stays out', () => {
    silent.paused = true;
    const element = new FakeMediaElement();
    element.play();
    lock.showPlaying('recording');
    assert.equal(silent.paused, true, 'a second element would read 0:00');
    assert.equal(mediaSession.playbackState, 'playing');
    recordingActive = true;
    lock.setPosition('synth', 1390, 14, 1);
    lock.setPosition('recording', 200, 30, 1);
    const at = mediaSession.positions.at(-1);
    assert.ok(at.duration === 200 && at.playbackRate === 1 && Math.abs(at.position - 30) < 0.5, 'the bar and times are set');
    lock.showPaused('recording');
    assert.equal(mediaSession.playbackState, 'paused');
    assert.equal(silent.paused, true);
    lock.setPosition('recording', 200, 31, 1);
    assert.equal(mediaSession.positions.at(-1).position, 31, 'the time is still written while paused');
    assert.ok(mediaSession.positions.filter(Boolean).every((p) => p.duration === 200), 'the synth running along as the clock does not write');
    recordingActive = false;
    element.pause();
    lock.releaseMediaEntry();
});

test('a recording that plays through Web Audio has no element, so the silent one holds it', () => {
    silent.paused = true;
    lock.showPlaying('recording');
    assert.equal(silent.paused, false);
    assert.equal(mediaSession.playbackState, 'playing');
    lock.showPaused('recording');
    assert.equal(mediaSession.playbackState, 'paused');
    assert.equal(silent.getAttribute('src') !== null, true, 'the entry stays for the Play button');
    lock.releaseMediaEntry();
});

test('buttons go to the recording while it is the active sound, otherwise to the synth', () => {
    lock.showPlaying('synth');
    recordingActive = true;
    handlers.pause();
    recordingActive = false;
    handlers.pause();
    assert.deepEqual(pressed, ['rec pause', 'synth pause']);
});

test('nothing is on show once released, and a position is ignored', () => {
    lock.releaseMediaEntry();
    const n = mediaSession.positions.length;
    lock.setPosition('synth', 200, 5, 1);
    assert.equal(mediaSession.positions.length, n);
    assert.equal(handlers.pause, null);
});

test('a pause that arrives after the entry was released (leaving the song) does not bring it back', () => {
    lock.showPlaying('synth');
    lock.releaseMediaEntry();
    lock.showPaused('synth');
    lock.showPaused('recording');
    assert.equal(mediaSession.playbackState, 'none');
    assert.equal(silent.getAttribute('src'), null);
});

test('leaving the song empties a paused media element, and a playing one is left alone', () => {
    const el = new FakeMediaElement();
    el.setAttribute('src', 'blob:stem');
    el.currentTime = 12;
    el.play();                                  // tracked by the play wrapper
    lock.showPlaying('recording');
    lock.releaseMediaEntry();
    assert.equal(el.getAttribute('src'), 'blob:stem', 'playing: left alone');
    el.pause();
    lock.releaseMediaEntry();
    assert.equal(el.getAttribute('src'), null, 'paused: its source is taken away, which drops its entry');
    el.play();                                  // played again: the source comes back where it was
    assert.equal(el.getAttribute('src'), 'blob:stem');
    assert.equal(el.currentTime, 12);
    el.pause();
});
