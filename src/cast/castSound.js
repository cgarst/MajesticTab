// castSound.js
// What the TV hears. It follows the sound the person has chosen: the Synth, or the Original (a recording, or the stems of a
// set, each part at its level and mute, and the Full band / Backing / Guitars choice that decides which are on). The phone
// mixes it, so the TV is sent one finished audio track and the cursor follows the recording's own sync points.
//
// Only a recording that is held decoded in memory can be mixed here; a YouTube video has no audio the app can read, and a very
// long file is streamed by the player, not held. Those are reported with a reason instead of casting the wrong sound.

import { getActiveRecording, getRealAudioActiveSource } from '../audioSync/realAudioController.js';
import { getEmbeddedSyncPoints } from '../audioSync/realAudioController.js';
import { getScoreContext } from '../audioSync/audioSyncController.js';
import { resolvePoints } from '../audioSync/pointCheck.js';
import { loadRecord } from '../audioSync/syncStore.js';
import { mediaToScore, scoreToMedia } from '../audioSync/syncMap.js';
import { scoreMsToTick, tickToScoreMs } from '../audioSync/scorePositions.js';
import { getSongKey } from '../soundPlayer.js';
import { isSoundOff, onMixerChange } from '../gpProcessor/gpPlayer.js';
import { SOUND_OFF_EVENT } from '../utils/soundSwitch.js';

export const RATE = 48000;

const originalSelected = () => Boolean(document.getElementById('mobileYtToggleBtn')?.classList.contains('active-audio-mode'));

/**
 * Which sound the cast should carry now: `{ kind: 'synth' }`, `{ kind: 'recording', recording }`, or
 * `{ kind: 'unavailable', reason }` for an Original the phone cannot mix (the cast then plays the Synth, and says so).
 */
export function chooseSound() {
    if (isSoundOff() || !originalSelected()) return { kind: 'synth' };
    const source = getRealAudioActiveSource();
    if (source === 'youtube') return { kind: 'unavailable', reason: 'The sound is a YouTube video, which cannot be sent to a TV' };
    const recording = getActiveRecording();
    if (!recording?.source) return { kind: 'unavailable', reason: 'The recording is not ready' };
    if (typeof recording.source.mixdown !== 'function') return { kind: 'unavailable', reason: 'This recording is too long to send to a TV' };
    return { kind: 'recording', recording };
}

/** A label for the cast's status line. */
export function soundLabel(choice) {
    return choice.kind === 'recording' ? 'Original' : 'Synth';
}

/** Calls `cb` when something that changes what the TV should hear changes: the sound, a stem or a mixer strip. Returns the stop function. */
export function watchSound(cb) {
    const stops = [];
    const watch = (id, options) => {
        const el = document.getElementById(id);
        if (!el) return;
        const observer = new MutationObserver(cb);
        observer.observe(el, options);
        stops.push(() => observer.disconnect());
    };
    watch('mobileYtToggleBtn', { attributes: true, attributeFilter: ['class'] });
    watch('mobileSynthToggleBtn', { attributes: true, attributeFilter: ['class'] });
    watch('ytDropdownPanel', { attributes: true, attributeFilter: ['data-rec-source'] });
    window.addEventListener(SOUND_OFF_EVENT, cb);
    stops.push(() => window.removeEventListener(SOUND_OFF_EVENT, cb));
    stops.push(onMixerChange(cb));
    // The stems: a part switched on or off, or a level moved, is announced by the source itself
    let off = () => {};
    const follow = () => {
        off();
        const choice = chooseSound();
        off = choice.kind === 'recording' && choice.recording.source.on ? choice.recording.source.on((e) => { if (e.type === 'parts') cb(); }) : () => {};
    };
    follow();
    const rewatch = () => { follow(); };
    window.addEventListener('majestictab:stem-mutes', cb);
    stops.push(() => window.removeEventListener('majestictab:stem-mutes', cb));
    const poll = setInterval(rewatch, 2000);
    stops.push(() => { clearInterval(poll); off(); });
    return () => stops.forEach((stop) => stop());
}

/**
 * The recording as the TV will hear it: its mix at 48 kHz, and how its time and the score's ticks map to one another through
 * the recording's sync points. Rejects when it has none (the cursor would have nowhere to go).
 * @returns {Promise<{ chunks: Float32Array[], endMs: number, tickAt: (ms: number) => number, msAt: (tick: number) => number }>}
 */
export async function mixRecording(recording, { signal, report = () => {} } = {}) {
    const context = getScoreContext();
    if (!context) throw new Error('The tab is not ready');
    const media = recording.media;
    const stored = recording.kind === 'embedded' ? getEmbeddedSyncPoints() : loadRecord(getSongKey(), media)?.points;
    if (!stored?.length) throw new Error('This recording has no map points, so the cursor cannot follow it');
    const points = resolvePoints(context.timeline, stored);
    if (!points.length) throw new Error('This recording has no map points, so the cursor cannot follow it');

    const parts = await recording.source.mixdown();
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    if (!parts.length) throw new Error('Every part of the recording is switched off');
    report(0.3);
    const seconds = Math.max(...parts.map((p) => p.buffer.duration));
    const frames = Math.ceil(seconds * RATE);
    const offline = new OfflineAudioContext(2, frames, RATE);
    for (const part of parts) {
        const node = offline.createBufferSource();
        node.buffer = part.buffer;
        const gain = offline.createGain();
        gain.gain.value = part.level;
        node.connect(gain).connect(offline.destination);
        node.start(0);
    }
    const mixed = await offline.startRendering();
    report(0.9);
    // The TV's own volume is the volume: only the mix of the parts is sent, kept from clipping
    const left = mixed.getChannelData(0);
    const right = mixed.getChannelData(1);
    const chunks = [];
    const STEP = RATE;   // one second at a time, interleaved, as the synth's export comes
    for (let at = 0; at < frames; at += STEP) {
        const n = Math.min(STEP, frames - at);
        const out = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) {
            out[2 * i] = Math.max(-1, Math.min(1, left[at + i]));
            out[2 * i + 1] = Math.max(-1, Math.min(1, right[at + i]));
        }
        chunks.push(out);
    }
    return {
        chunks,
        endMs: (frames / RATE) * 1000,
        tickAt: (ms) => scoreMsToTick(context.timeline, mediaToScore(points, ms)),
        msAt: (tick) => scoreToMedia(points, tickToScoreMs(context.timeline, tick)),
    };
}
