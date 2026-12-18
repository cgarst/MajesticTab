import test from 'node:test';
import assert from 'node:assert/strict';

// A browser-ish page with the Android bridge, before the modules read it
const calls = [];
globalThis.window = globalThis;
globalThis.document = { hidden: false, addEventListener() {}, getElementById() { return null; } };
globalThis.AndroidMediaSession = {
    isAvailable: () => true,
    update: (...args) => calls.push(['update', ...args]),
    release: () => calls.push(['release']),
};
globalThis.addEventListener = () => {};

const lock = await import('../src/utils/iosAudioUnlock.js');
const { setAndroidMediaHandler } = await import('../src/utils/androidMediaSession.js');

const song = { title: 'Song', artist: 'Artist', album: 'Album', coverUrl: 'https://example.invalid/c.jpg' };
lock.setNowPlayingProvider(() => song);
const pressed = [];
lock.setLockScreenControls({
    play: () => pressed.push(['play']),
    pause: () => pressed.push(['pause']),
    seekBy: (s) => pressed.push(['seekBy', s]),
    seekTo: (s) => pressed.push(['seekTo', s]),
});
lock.initIOSAudioUnlock();

test('playing shows the song with its position, and a steady position is not re-sent', () => {
    lock.setLockScreenPosition(200, 10, 1);
    assert.equal(calls.length, 0, 'nothing is shown before a sound plays');
    lock.enableIOSAudioPlayback();
    assert.deepEqual(calls.at(-1), ['update', 'Song', 'Artist', 'Album', 'https://example.invalid/c.jpg', true, 10000, 200000, 1]);
    const n = calls.length;
    lock.setLockScreenPosition(200, 10.5, 1);
    assert.equal(calls.length, n, 'the notification carries on by itself');
    lock.setLockScreenPosition(200, 60, 1);
    assert.equal(calls.length, n + 1, 'a seek is sent');
    assert.equal(calls.at(-1)[6], 60000);
});

test('the notification buttons press the lock screen controls', () => {
    globalThis.__onAndroidMediaAction('pause', 0);
    globalThis.__onAndroidMediaAction('seekBy', -10);
    globalThis.__onAndroidMediaAction('seekTo', 42);
    assert.deepEqual(pressed, [['pause'], ['seekBy', -10], ['seekTo', 42]]);
});

test('paused in the app drops the entry; paused from the background keeps it for a while', () => {
    lock.pauseIOSAudioPlayback({ linger: true });
    assert.deepEqual(calls.at(-1), ['release']);

    lock.enableIOSAudioPlayback();
    globalThis.document.hidden = true;
    lock.pauseIOSAudioPlayback({ linger: true });
    assert.equal(calls.at(-1)[5], false, 'shown as paused');
    lock.pauseIOSAudioPlayback();
    assert.deepEqual(calls.at(-1), ['release']);
    globalThis.document.hidden = false;
});
