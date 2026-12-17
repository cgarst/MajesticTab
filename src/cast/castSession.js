// castSession.js
// One cast at a time: the open score is rendered as a video (castRender.js), handed to the app, and played on a TV. From
// then on this device is only a controller. The reader's own player keeps running silently beside the TV and follows
// it, so the bar, the position and the loop controls keep working; the transport actions the person makes (play, pause,
// seek) go to the TV instead of the local player.

import { jamPlayerControl, setSoundOff, isSoundOff, setTransportInterceptor } from '../gpProcessor/gpPlayer.js';
import { showToast } from '../utils/toast.js';
import { canRenderCast, profileFor, renderCastVideo } from './castRender.js';
import { controlCast, isCastNative, onCastStatus, sendVideo, startCast, stopCast } from './castTransport.js';

/** @typedef {{ phase: 'idle'|'rendering'|'sending'|'starting'|'casting', receiver: object|null, progress: number, stage: string, tv: string, time: number, seconds: number }} CastState */

const DRIFT_MS = 500;   // how far the local player may be from the TV before it is moved

/** @type {CastState} */
let state = { phase: 'idle', receiver: null, progress: 0, stage: '', tv: 'loading', time: 0, seconds: 0 };
const listeners = new Set();
let abort = null;
let unlisten = null;
let soundWasOff = false;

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
    video: 'Drawing the video',
    finish: 'Finishing the video',
};
const SHARE = { layout: [0, 0.05], audio: [0.05, 0.15], video: [0.15, 0.85], finish: [0.85, 0.9] };

function interceptor(action, payload) {
    if (state.phase === 'idle') return false;
    if (state.phase !== 'casting') return true;   // nothing to play yet
    const run = (promise) => promise.catch((error) => showToast(`The TV did not respond: ${error}`, 'error'));
    switch (action) {
        case 'playPause':
            run(controlCast(state.tv === 'playing' || state.tv === 'buffering' ? 'pause' : 'play'));
            return true;
        case 'seekMs':
            run(controlCast('seek', Math.max(0, payload.timeMs) / 1000));
            return true;
        case 'seekTick':
            jamPlayerControl.seekTick(payload.tick);
            run(controlCast('seek', jamPlayerControl.timeMs() / 1000));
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
    soundWasOff = isSoundOff();
    jamPlayerControl.pause();
    set({ phase: 'rendering', receiver, progress: 0, stage: STAGES.layout, tv: 'loading', time: 0, seconds: 0 });
    document.body.classList.add('casting');
    setTransportInterceptor(interceptor);
    try {
        const horizontal = api.settings?.display?.layoutMode === window.alphaTab?.LayoutMode?.Horizontal;
        const { bytes, seconds } = await renderCastVideo({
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
        set({ phase: 'sending', stage: 'Sending the video to the app', seconds });
        await sendVideo(bytes, (f) => set({ progress: 0.9 + 0.08 * f }));
        if (signal.aborted) return;
        set({ phase: 'starting', stage: `Starting on ${receiver.name}`, progress: 0.98 });
        unlisten = await onCastStatus(onStatus);
        await startCast(receiver, seconds);
        if (signal.aborted) { await stopCast().catch(() => {}); return; }
        // The song is silent here (the TV has the sound); the reader's player only keeps the place
        setSoundOff(true);
        const at = jamPlayerControl.timeMs();
        set({ phase: 'casting', stage: '', progress: 1 });
        if (at > 1000) controlCast('seek', at / 1000).catch(() => {});
    } catch (error) {
        const cancelled = signal.aborted || error?.name === 'AbortError';
        await endCast(true);
        if (!cancelled) throw error instanceof Error ? error : new Error(String(error));
    }
}

/** Ends the cast: the TV goes back to its home screen and the reader's own tab and sound return. */
export async function endCast(stopTv = true) {
    if (state.phase === 'idle') return;
    abort?.abort();
    abort = null;
    unlisten?.();
    unlisten = null;
    setTransportInterceptor(null);
    jamPlayerControl.pause();
    setSoundOff(soundWasOff);
    document.body.classList.remove('casting');
    set({ phase: 'idle', receiver: null, progress: 0, stage: '', tv: 'loading', time: 0, seconds: 0 });
    if (stopTv) await stopCast().catch(() => {});
}

// A different song ends the cast: the video is of the one that was open
window.addEventListener('majestictab:file-loaded', () => { if (state.phase !== 'idle') endCast(true); });
