// lockScreenSource.js
// Puts the Original audio and the stems on the iOS lock screen the way the Synth is: while a recording plays the
// entry shows the song, its bar and times and its buttons work; after a pause it waits a short while for Play, then
// goes (see utils/iosAudioUnlock.js). Called once for every source the app opens (file, stem set, audio in the tab file).

import { enableIOSAudioPlayback, pauseIOSAudioPlayback, setLockScreenPosition } from '../utils/iosAudioUnlock.js';
import { isSynthPlaying } from '../gpProcessor/gpPlayer.js';

let ticker = null;

function pushPosition(source) {
    const durationMs = source.durationMs;
    if (!(durationMs > 0)) return;
    setLockScreenPosition(durationMs / 1000, source.getTimeMs() / 1000, source.getRate?.() || 1);
}

export function watchSourceForLockScreen(source) {
    if (!source?.on) return;
    source.on((e) => {
        if (e.type === 'state' || e.type === 'rate') {
            if (e.type === 'rate' && !source.isPlaying()) return;
            if (source.isPlaying()) {
                enableIOSAudioPlayback({ recording: true });
                pushPosition(source);
                if (!ticker) {
                    ticker = setInterval(() => {
                        if (!source.isPlaying()) { clearInterval(ticker); ticker = null; return; }
                        pushPosition(source);
                    }, 1000);
                }
            } else if (!isSynthPlaying()) {
                // Another sound took over (the Synth started) leaves the entry to that sound
                pauseIOSAudioPlayback({ linger: true, holdPaused: true });
                pushPosition(source);
            }
        } else if (e.type === 'time' && source.isPlaying()) {
            pushPosition(source);
        }
    });
}
