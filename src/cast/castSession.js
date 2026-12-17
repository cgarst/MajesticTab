// castSession.js
// One cast at a time: the open score is drawn as an HLS stream (castRender.js, castFeed.js), served by the app, and played on
// a TV. From then on this device is only a controller. The reader's own player keeps running silently beside the TV and follows
// it, so the bar, the position and the loop controls keep working; the transport actions the person makes (play, pause,
// seek) go to the TV instead of the local player.

import { jamPlayerControl, setCastMuted, setTransportInterceptor } from '../gpProcessor/gpPlayer.js';
import { pauseRealAudio } from '../audioSync/realAudioController.js';
import { showToast } from '../utils/toast.js';
import { setScreenAwake } from '../utils/screenAwake.js';
import { canRenderCast, profileFor, createCastStream } from './castRender.js';
import { feedSegments } from './castFeed.js';
import { controlCast, isCastNative, onCastSegment, onCastStatus, putSegment, reloadCast, startCast, stopCast } from './castTransport.js';
import { soundLabel, soundSignature, watchSound } from './castSound.js';

/** @typedef {{ phase: 'idle'|'rendering'|'starting'|'casting', receiver: object|null, progress: number, stage: string, tv: string, time: number, seconds: number, sound: string, speed: number }} CastState */

const DRIFT_MS = 500;   // how far the local player may be from the TV before it is moved

/** @type {CastState} */
let state = { phase: 'idle', receiver: null, progress: 0, stage: '', tv: 'loading', time: 0, seconds: 0, sound: '', speed: 0 };
const listeners = new Set();
let abort = null;
let unlisten = null;
let unlistenSegments = null;
let stream = null;
let feed = null;
let stopWatching = null;
let changing = false;
let changeAgain = false;
let changeTimer = null;
let castSignature = null;   // the sound the TV has, so that only a real change mixes again
let pendingSignature = null;   // the sound waiting out the moment's quiet
let held = null;   // the TV is held for a new mix: true if it was playing, false if the person had paused it

const emit = () => listeners.forEach((cb) => { try { cb(state); } catch (e) { console.error('[Cast]', e); } });
const set = (patch) => { state = { ...state, ...patch }; emit(); };

export const getCastState = () => state;
export const isCasting = () => state.phase !== 'idle';

export function onCastChange(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
}

let supported = null;
/** Whether this build and webview can cast: the native app, and a webview that can encode the video. */
export async function castSupported() {
    if (!isCastNative()) return false;
    supported ??= await canRenderCast();
    return supported;
}

const STAGES = {
    layout: 'Laying out the tab',
    audio: 'Playing the song',
};
const SHARE = { layout: [0, 0.1], audio: [0.1, 0.9] };

const heardRecording = () => stream?.sound.kind === 'recording';

function interceptor(action, payload) {
    if (state.phase === 'idle') return false;
    if (state.phase !== 'casting' || changing) return true;   // nothing to play yet
    const run = (promise) => promise.catch((error) => showToast(`The TV did not respond: ${error}`, 'error'));
    switch (action) {
        case 'playPause':
            run(controlCast(state.tv === 'playing' || state.tv === 'buffering' ? 'pause' : 'play'));
            return true;
        case 'seekMs':
            if (heardRecording()) {
                // The bar speaks in the synth's time; the TV's clock is the recording's, so the place goes by the score
                jamPlayerControl.seekMs(payload.timeMs);
                run(controlCast('seek', stream.secondsAt(jamPlayerControl.snapshot().tick)));
            } else {
                run(controlCast('seek', Math.max(0, payload.timeMs) / 1000));
            }
            return true;
        case 'seekTick':
            jamPlayerControl.seekTick(payload.tick);
            run(controlCast('seek', heardRecording() ? stream.secondsAt(payload.tick) : jamPlayerControl.timeMs() / 1000));
            return true;
        case 'speed':
            showToast('The tempo cannot change while casting', 'info');
            return true;
        default:
            return false;
    }
}

/** The local player follows the TV: same play or pause, and moved when it has drifted. */
function follow(status) {
    const snapshot = jamPlayerControl.snapshot();
    const playing = status.state === 'playing';
    if (heardRecording() && stream) {
        // A recording's time is not the synth's: the two are compared by where in the score they are. Neither player runs here
        // (starting the synth would take the Original's place); the place is moved instead
        if (Math.abs(stream.secondsAt(snapshot.tick) - status.time) > DRIFT_MS / 1000) jamPlayerControl.seekTick(stream.tickAt(status.time));
        return;
    }
    if (playing && !snapshot.playing) jamPlayerControl.play();
    else if (!playing && snapshot.playing) jamPlayerControl.pause();
    const ms = status.time * 1000;
    if (Math.abs(jamPlayerControl.timeMs() - ms) > DRIFT_MS) jamPlayerControl.seekMs(ms);
}

function onStatus(status) {
    if (state.phase !== 'casting') return;
    if (status.state === 'lost') { showToast('The TV cannot be reached', 'error'); endCast(true); return; }
    if (status.state === 'ended') { endCast(true); return; }
    set({ tv: status.state, time: status.time });
    follow(status);
}

/** Renders the open score and plays it on `receiver`. Rejects with the reason it could not (a person's cancel is not one). */
export async function startCasting(receiver) {
    if (state.phase !== 'idle') return;
    const api = window.gpApi;
    if (!api?.score) throw new Error('Open a Guitar Pro tab to cast it');
    if (document.getElementById('jamToggleBtn')?.classList.contains('jam-active')) throw new Error('Casting is off during a Jam session');
    abort = new AbortController();
    const { signal } = abort;
    jamPlayerControl.pause();
    pauseRealAudio();
    setCastMuted(true);   // the TV has the sound from here on
    set({ phase: 'rendering', receiver, progress: 0, stage: STAGES.layout, tv: 'loading', time: 0, seconds: 0 });
    document.body.classList.add('casting');
    // The phone draws the video as the TV plays it, and a page that is asleep stops drawing
    setScreenAwake('cast', true);
    setTransportInterceptor(interceptor);
    try {
        const horizontal = api.settings?.display?.layoutMode === window.alphaTab?.LayoutMode?.Horizontal;
        stream = await createCastStream({
            api,
            horizontal,
            profile: profileFor(receiver.model),
            signal,
            onProgress: (phase, fraction) => {
                const [from, to] = SHARE[phase];
                set({ progress: from + (to - from) * fraction, stage: STAGES[phase] });
            },
        });
        if (signal.aborted) return;
        set({ phase: 'starting', stage: `Starting on ${receiver.name}`, progress: 0.95, seconds: stream.seconds, sound: soundLabel(stream.sound) });
        if (stream.sound.notice) showToast(`${stream.sound.notice}. Casting the Synth instead`, 'info');
        // The TV asks for the pieces it plays; they are drawn as it asks
        feed = feedSegments(stream, {
            put: putSegment,
            // Seconds of song drawn per second: under 1 the TV has to stop and wait
            onDrawn: (ms) => set({ speed: (stream?.segmentSeconds || 0) / Math.max(0.001, ms / 1000) }),
            onError: (error) => { showToast(`Could not draw the video: ${error.message || error}`, 'error'); endCast(true); },
        });
        unlistenSegments = await onCastSegment((key) => feed?.want(key));
        unlisten = await onCastStatus(onStatus);
        await startCast(receiver, stream.seconds, stream.segmentSeconds);
        if (signal.aborted) { await stopCast().catch(() => {}); return; }
        // The song is silent here (the TV has the sound); the reader's player only keeps the place
        const at = jamPlayerControl.timeMs();
        set({ phase: 'casting', stage: '', progress: 1 });
        castSignature = soundSignature();
        stopWatching = watchSound(soundChanged);
        if (at > 1000) controlCast('seek', at / 1000).catch(() => {});
    } catch (error) {
        const cancelled = signal.aborted || error?.name === 'AbortError';
        await endCast(true);
        if (!cancelled) throw error instanceof Error ? error : new Error(String(error));
    }
}

const tvControl = (action) => controlCast(action).catch((error) => console.warn(`[Cast] ${action}:`, error));

/** Pauses the TV while the new sound is mixed, so that the old one does not play on. */
function hold() {
    if (held !== null) return;
    held = state.tv === 'playing' || state.tv === 'buffering';
    set({ stage: 'Changing the sound' });
    if (held) tvControl('pause');
}

/** No new mix after all: the TV goes on as it was. */
function release() {
    if (held) tvControl('play');
    held = null;
    set({ stage: '' });
}

/** The sound, a stem or a mixer strip changed: the TV is paused at once, and after a moment's quiet the sound is mixed again. */
function soundChanged() {
    if (state.phase !== 'casting') return;
    // Much on the page moves while a cast runs (the player follows the TV); only a different sound is mixed again
    const signature = soundSignature();
    if (signature === null) {   // the recording is still loading: look again, as its arrival may move nothing on the page
        clearTimeout(changeTimer);
        changeTimer = setTimeout(soundChanged, 600);
        return;
    }
    if (signature === pendingSignature) return;   // already waiting on it: other stirs must not put the mix off
    clearTimeout(changeTimer);
    if (signature === castSignature) {
        pendingSignature = null;
        if (!changing && held !== null) release();
        return;
    }
    pendingSignature = signature;
    hold();
    changeTimer = setTimeout(applySoundChange, 600);
}

async function applySoundChange() {
    if (state.phase !== 'casting' || !stream) return;
    if (changing) { changeAgain = true; return; }
    changing = true;
    let loaded = false;
    try {
        castSignature = soundSignature();
        pendingSignature = null;
        feed?.reset();
        const changed = await stream.changeSound();
        feed?.reset();
        await reloadCast(changed.seconds, stream.segmentSeconds, changed.resume(state.time));
        loaded = true;
        // Loading starts the TV playing: it is paused again if the person had paused it, or another change is waiting
        if (held === false || changeAgain) await tvControl('pause');
        set({ seconds: changed.seconds, sound: soundLabel(changed), tv: 'loading' });
        if (changed.notice) showToast(`${changed.notice}. Casting the Synth instead`, 'info');
    } catch (error) {
        if (state.phase !== 'idle') showToast(`Could not change the sound: ${error?.message || error}`, 'error');
    } finally {
        changing = false;
        if (changeAgain && state.phase === 'casting') {
            changeAgain = false;
            applySoundChange();
        } else if (loaded) {
            held = null;
            set({ stage: '' });
        } else if (state.phase === 'casting') {
            release();
        }
    }
}

/** Ends the cast: the TV goes back to its home screen and the reader's own tab and sound return. */
export async function endCast(stopTv = true) {
    if (state.phase === 'idle') return;
    abort?.abort();
    abort = null;
    unlisten?.();
    unlisten = null;
    unlistenSegments?.();
    unlistenSegments = null;
    feed?.stop();
    feed = null;
    stopWatching?.();
    stopWatching = null;
    clearTimeout(changeTimer);
    changing = false;
    changeAgain = false;
    held = null;
    pendingSignature = null;
    setTransportInterceptor(null);
    jamPlayerControl.pause();
    pauseRealAudio();
    setCastMuted(false);
    document.body.classList.remove('casting');
    setScreenAwake('cast', false);
    set({ phase: 'idle', receiver: null, progress: 0, stage: '', tv: 'loading', time: 0, seconds: 0, sound: '', speed: 0 });
    if (stopTv) await stopCast().catch(() => {});
    // The reader's layout comes back once nothing is being drawn
    const done = stream;
    stream = null;
    await done?.dispose().catch(() => {});
}

// A different song ends the cast: the video is of the one that was open
window.addEventListener('majestictab:file-loaded', () => { if (state.phase !== 'idle') endCast(true); });
