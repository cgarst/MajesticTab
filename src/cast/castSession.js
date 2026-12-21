// castSession.js
// One cast at a time, lasting until the person stops it: opening another tab puts that one on the TV. The open score is drawn as an HLS stream (castRender.js, castFeed.js), served by the app, and played on
// a TV. From then on this device is only a controller. The reader's own player keeps running silently beside the TV and follows
// it, so the bar, the position and the loop controls keep working; the transport actions the person makes (play, pause,
// seek) go to the TV instead of the local player.

import { jamPlayerControl, setCastMuted, setTransportInterceptor, synthPlayerState } from '../gpProcessor/gpPlayer.js';
import { pauseRealAudio } from '../audioSync/realAudioController.js';
import { setTvTransport } from '../utils/navigationUtils.js';
import { gamepadManager } from '../utils/gamepadManager.js';
import { showToast } from '../utils/toast.js';
import { setScreenAwake } from '../utils/screenAwake.js';
import { canRenderCast, profileFor, createCastStream, pictureSignature } from './castRender.js';
import { gpState } from '../gpProcessor/gpHandler.js';
import { feedSegments } from './castFeed.js';
import { controlCast, isCastNative, onCastSegment, onCastStatus, putSegment, reloadCast, startCast, stopCast } from './castTransport.js';
import { soundLabel, soundSignature, watchSound } from './castSound.js';

/** @typedef {{ phase: 'idle'|'rendering'|'starting'|'casting'|'waiting', receiver: object|null, progress: number, stage: string, tv: string, time: number, seconds: number, sound: string, speed: number }} CastState */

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
let recounting = false;   // the stream is being loaded again for a count-in
let changeAgain = false;
let changeTimer = null;
let castSignature = null;   // { sound, picture }: what the TV has, so that only a real change is made again
let pendingSignature = null;   // the change waiting out the moment's quiet
let settingsPoll = null;
let castFile = null;
let tvStarted = false;   // the TV has a stream of this cast: the next one is loaded in its place
let changingSong = null;   // { file, tick, playing } while another file is being opened
let held = null;   // the TV is held for a new mix: true if it was playing, false if the person had paused it
let wasReading = false;   // Reading mode was on when the cast took over: it comes back afterwards

const emit = () => listeners.forEach((cb) => { try { cb(state); } catch (e) { console.error('[Cast]', e); } });
const set = (patch) => { state = { ...state, ...patch }; showTransport(); emit(); };

const BUFFER_SHOWN_MS = 500;   // a shorter hiccup of the TV's does not flash the spinner
let bufferTimer = null;
let longBuffer = false;
let tvBusy = false;
/** The reader's play button follows the TV, and waits with it. */
function showTransport() {
    if (state.tv !== 'buffering') {
        clearTimeout(bufferTimer);
        bufferTimer = null;
        longBuffer = false;
    } else if (!bufferTimer) {
        bufferTimer = setTimeout(() => { longBuffer = true; showTransport(); }, BUFFER_SHOWN_MS);
    }
    if (state.phase === 'idle' || state.phase === 'waiting') { tvBusy = false; setTvTransport(null); return; }
    // The buffering that follows a load is part of the load: the spinner stays until the TV plays or pauses
    tvBusy = state.phase !== 'casting' || Boolean(state.stage) || state.tv === 'loading' || longBuffer || (tvBusy && state.tv === 'buffering');
    setTvTransport({ playing: state.tv === 'playing' || state.tv === 'buffering', busy: tvBusy });
}

export const isCasting = () => state.phase !== 'idle';

/** Where the TV is, as a score tick, else null (castHost.js tells a browser's page). */
export const castTick = () => stream?.tickAt(state.time) ?? null;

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
    audio: 'Preparing the sound',
};
const SHARE = { layout: [0, 0.1], audio: [0.1, 0.9] };

const heardRecording = () => stream?.sound.kind === 'recording';

let seekTimer = null;
/** The TV is held on the last picture, the music over. */
const atSongEnd = () => Boolean(stream) && state.tv === 'paused' && state.time >= stream.songSeconds - 0.5;

const reply = (promise) => promise.catch((error) => showToast(`The TV did not respond: ${error}`, 'error'));

/** The play button's press: pause or play (counted in as set), and from the start again once the song is over. */
function togglePlay() {
    if (changing) return;   // the stream is being loaded again
    if (state.tv === 'playing' || state.tv === 'buffering') { reply(controlCast('pause')); return; }
    const over = atSongEnd();
    const at = over ? 0 : state.time;
    const lead = stream.countIn;
    const counted = stream.countInAt(at, synthPlayerState.countInMode);
    const here = Boolean(lead) && Math.abs(lead.at - at) < 0.05;   // the stream has a count-in at this very place
    if (counted && !(here && lead.beats === counted.beats)) { recount(counted, at, true); return; }
    // To the start of the count-in that is there, or past one that is no longer wanted
    const to = counted ? lead.at : over || here ? stream.streamTime(at) : null;
    reply(to === null ? controlCast('play') : controlCast('seek', to).then(() => controlCast('play')));
}

/**
 * Loads the stream again with `countIn` in it (null: without one), at `at` seconds of the song. A count-in is part of the
 * video, so it can only be put where Play is pressed, and taken out before a seek would play through it again.
 */
async function recount(countIn, at, playing) {
    const mine = stream;
    if (!mine || changing) return;
    changing = true;
    recounting = true;
    set({ stage: 'Updating the TV' });
    try {
        feed?.reset();
        await mine.setCountIn(countIn);
        if (stream !== mine) return;
        feed?.reset();
        await reloadCast(mine.seconds, mine.segmentSeconds, countIn ? countIn.at : mine.streamTime(at), songNames());
        if (!playing) await tvControl('pause');   // loading starts the TV playing
        set({ tv: 'loading', time: at });
    } catch (error) {
        if (stream === mine) showToast(`Could not update the TV: ${error?.message || error}`, 'error');
    } finally {
        if (stream === mine) {
            changing = false;
            recounting = false;
            set({ stage: '' });
            if (changeAgain) { changeAgain = false; applyChange(); }
        }
    }
}

/** Moves the TV. One press can arrive twice (the ruler, then the recording it moves), so the last of a burst is sent. */
function seekTv(seconds) {
    clearTimeout(seekTimer);
    const at = Math.max(0, seconds);
    set({ time: at });
    seekTimer = setTimeout(() => {
        if (!stream) return;
        // Back past a count-in: it is taken out, or playing on would count in the middle of the song
        if (stream.countIn && at < stream.countIn.at) recount(null, at, state.tv === 'playing' || state.tv === 'buffering');
        else reply(controlCast('seek', stream.streamTime(at)));
    }, 80);
}

let hooked = null;   // the recording's player, while its controls are the TV's
/**
 * The recording's own controls (its audio bar, back 10 seconds, the ruler through the map) act on the player in this
 * device. While that recording is what the TV plays, they are turned to the TV; the local player only keeps the place.
 */
function hookRecording() {
    const source = stream?.sound.source || null;
    if (hooked?.source === source) return;
    unhookRecording();
    if (!source) return;
    const own = { seek: source.seek, play: source.play, pause: source.pause };
    const mine = (action) => controlCast(action).catch((error) => console.warn(`[Cast] ${action}:`, error));
    const wrapped = {
        seek: (ms) => {
            own.seek.call(source, ms);
            if (state.phase === 'casting' && !changing) seekTv(ms / 1000);
        },
        play: () => togglePlay(),
        pause: () => mine('pause'),
    };
    Object.assign(source, wrapped);
    hooked = { source, own, keepPlace: (ms) => own.seek.call(source, ms) };
}
function unhookRecording() {
    if (!hooked) return;
    Object.assign(hooked.source, hooked.own);
    hooked = null;
}

function interceptor(action, payload) {
    if (state.phase === 'idle' || state.phase === 'waiting') return false;
    if (state.phase !== 'casting' || changing) return action !== 'speed';   // nothing to play yet
    switch (action) {
        case 'playPause':
            togglePlay();
            return true;
        case 'seekMs':
            if (heardRecording()) {
                // The bar speaks in the synth's time; the TV's clock is the recording's, so the place goes by the score
                jamPlayerControl.seekMs(payload.timeMs);
                seekTv(stream.secondsAt(jamPlayerControl.snapshot().tick));
            } else {
                jamPlayerControl.seekMs(payload.timeMs);
                seekTv(payload.timeMs / 1000);
            }
            return true;
        case 'seekTick':
            jamPlayerControl.seekTick(payload.tick);
            seekTv(stream.secondsAt(payload.tick));   // from the tick: the local player's time is updated later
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
        // Neither player runs here (starting the synth would take the Original's place). The recording's own player is moved
        // to where the TV is, and the reader draws its cursor and bar from that; a recording's time is not the synth's
        if (hooked && Math.abs(hooked.source.getTimeMs() - status.time * 1000) > DRIFT_MS) hooked.keepPlace(status.time * 1000);
        return;
    }
    if (playing && !snapshot.playing) jamPlayerControl.play();
    else if (!playing && snapshot.playing) jamPlayerControl.pause();
    const ms = status.time * 1000;
    if (Math.abs(jamPlayerControl.timeMs() - ms) > DRIFT_MS) jamPlayerControl.seekMs(ms);
}

function onStatus(status) {
    if (state.phase !== 'casting' || recounting) return;
    if (status.state === 'lost') { showToast('The TV cannot be reached', 'error'); endCast(true); return; }
    if (status.state === 'failed') { showToast('The TV could not play the video', 'error'); endCast(true); return; }
    if (status.state === 'ended') { endCast(true); return; }
    // The music is over: paused inside the held picture, the TV keeps showing where the song ended
    const time = stream ? stream.songTime(status.time) : status.time;
    const over = stream && time >= stream.songSeconds;
    if (over && status.state === 'playing') tvControl('pause');
    const shown = { ...status, time: over ? stream.songSeconds - 0.05 : time };   // just inside, for the local player
    set({ tv: shown.state, time: shown.time });
    // During the count-in the TV plays and the song does not yet
    follow(stream?.countingAt(status.time) ? { ...shown, state: 'paused' } : shown);
}

/** The reader hands its sound and transport to the cast. */
function takeOver() {
    jamPlayerControl.pause();
    pauseRealAudio();
    setCastMuted(true);   // the TV has the sound from here on
    // Reading mode hides the controls, which are all this device is for now
    if (document.body.classList.contains('reading-mode')) {
        wasReading = true;
        gamepadManager.toggleTopBar(false);
    }
    const reading = document.getElementById('readingDockBtn');
    if (reading) reading.disabled = true;
    document.body.classList.add('casting');
    // The phone draws the video as the TV plays it, and a page that is asleep stops drawing
    setScreenAwake('cast', true);
    setTransportInterceptor(interceptor);
}

function handBack() {
    setTransportInterceptor(null);
    jamPlayerControl.pause();
    pauseRealAudio();
    setCastMuted(false);
    document.body.classList.remove('casting');
    setScreenAwake('cast', false);
    const reading = document.getElementById('readingDockBtn');
    if (reading) reading.disabled = false;
    if (wasReading) {
        wasReading = false;
        gamepadManager.toggleTopBar(true);
    }
}

/** Renders the open score and plays it on `receiver`. Rejects with the reason it could not (a person's cancel is not one). */
export async function startCasting(receiver) {
    if (state.phase !== 'idle') return;
    if (!window.gpApi?.score) throw new Error('Open a Guitar Pro tab to cast it');
    if (document.getElementById('jamToggleBtn')?.classList.contains('jam-active')) throw new Error('Leave the Jam to cast');
    tvStarted = false;
    set({ phase: 'rendering', receiver, progress: 0, stage: STAGES.layout, tv: 'loading', time: 0, seconds: 0 });
    try {
        await castOpenScore();
    } catch (error) {
        if (error?.name === 'AbortError') return;   // stopped, or another tab was opened and is being cast instead
        await endCast(true);
        throw error instanceof Error ? error : new Error(String(error));
    }
}

/** The open song's name and artist, as the reader names them. */
function songNames() {
    const file = gpState.currentFile;
    const score = window.gpApi?.score;
    return {
        title: file?.librarySongTitle || file?.songTitle || score?.title || file?.name?.replace(/\.[^/.]+$/, '') || '',
        artist: file?.artist || score?.artist || '',
    };
}

/**
 * Draws the open score and puts it on the TV, from `tick` (else where the reader is), playing or paused. Throws an
 * AbortError when the cast was stopped or another file opened meanwhile.
 */
async function castOpenScore({ tick = null, playing = true } = {}) {
    const receiver = state.receiver;
    abort = new AbortController();
    const { signal } = abort;
    const stopped = () => { if (signal.aborted) throw new DOMException('Cancelled', 'AbortError'); };
    castFile = gpState.currentFile;
    takeOver();
    set({ phase: 'rendering', progress: 0, stage: STAGES.layout, tv: 'loading', time: 0, seconds: 0 });
    for (let i = 0; i < 200 && !jamPlayerControl.isReady(); i++) await new Promise((r) => setTimeout(r, 100));
    stopped();
    const made = await createCastStream({
        api: window.gpApi,
        profile: profileFor(receiver.model),
        signal,
        onProgress: (phase, fraction) => {
            const [from, to] = SHARE[phase];
            if (!signal.aborted) set({ progress: from + (to - from) * fraction, stage: STAGES[phase] });
        },
    });
    if (signal.aborted) { made.dispose({ keepLayout: true }); stopped(); }
    stream = made;
    set({ phase: 'starting', stage: `Starting on ${receiver.name}`, progress: 0.95, seconds: stream.songSeconds, sound: soundLabel(stream.sound) });
    if (stream.sound.notice) showToast(`${stream.sound.notice}. Casting the Synth instead`, 'info');
    // Where the reader is, in the time of the sound the TV has
    let at = tick !== null ? stream.secondsAt(tick)
        : heardRecording() ? stream.secondsAt(jamPlayerControl.snapshot().tick) : jamPlayerControl.timeMs() / 1000;
    if (!(at > 1)) at = 0;
    const countIn = playing ? stream.countInAt(at, synthPlayerState.countInMode) : null;
    if (countIn) await made.setCountIn(countIn);
    stopped();
    const from = countIn ? countIn.at : stream.streamTime(at);
    // The TV asks for the pieces it plays; they are drawn as it asks
    feed = feedSegments(stream, {
        put: putSegment,
        // Seconds of song drawn per second: under 1 the TV has to stop and wait
        onDrawn: (ms) => set({ speed: (stream?.segmentSeconds || 0) / Math.max(0.001, ms / 1000) }),
        onError: (error) => { showToast(`Could not draw the video: ${error.message || error}`, 'error'); endCast(true); },
    });
    const segments = await onCastSegment((key) => feed?.want(key));
    if (signal.aborted) { segments(); stopped(); }
    unlistenSegments = segments;
    const statuses = await onCastStatus(onStatus);
    if (signal.aborted) { statuses(); stopped(); }
    unlisten = statuses;
    if (tvStarted) await reloadCast(stream.seconds, stream.segmentSeconds, from, songNames());
    else await startCast(receiver, stream.seconds, stream.segmentSeconds, songNames(), stream.media);
    if (signal.aborted && state.phase === 'idle') await stopCast().catch(() => {});
    stopped();
    const first = !tvStarted;
    tvStarted = true;
    // The song is silent here (the TV has the sound); the reader's player only keeps the place
    set({ phase: 'casting', stage: '', progress: 1 });
    hookRecording();
    castSignature = signatures();
    stopWatching = watchSound(settingsChanged);
    // Many controls change the picture (View, Practice, Guitar, Settings): they are read, not each listened to
    settingsPoll = setInterval(settingsChanged, 1000);
    if (first && from > 0) await tvControl('seek', from);
    if (!playing) await tvControl('pause');
}

/** Lets go of the score on the TV (not of the TV): nothing more is drawn, watched or heard from it. */
function dropScore({ keepLayout = false } = {}) {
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
    clearInterval(settingsPoll);
    clearTimeout(seekTimer);
    clearTimeout(changeTimer);
    unhookRecording();
    changing = false;
    recounting = false;
    changeAgain = false;
    held = null;
    pendingSignature = null;
    // The reader's layout comes back once nothing is being drawn
    const done = stream;
    stream = null;
    return done ? done.dispose({ keepLayout }).catch(() => {}) : Promise.resolve();
}

const tvControl = (action, seconds) => controlCast(action, seconds).catch((error) => console.warn(`[Cast] ${action}:`, error));

/** What is heard and drawn now; `sound` is null while a recording is loading. */
const signatures = () => ({ sound: soundSignature(), picture: pictureSignature(window.gpApi) });

/** Pauses the TV while the change is made, so that the old sound and picture do not play on. */
function hold() {
    if (held !== null) return;
    held = state.tv === 'playing' || state.tv === 'buffering';
    set({ stage: 'Updating the TV' });
    if (held) tvControl('pause');
}

/** Nothing to change after all: the TV goes on as it was. */
function release() {
    if (held) tvControl('play');
    held = null;
    set({ stage: '' });
}

/** A setting may have changed: the TV is paused at once, and after a moment's quiet what differs is made again. */
function settingsChanged() {
    if (state.phase !== 'casting' || !window.gpApi?.score) return;
    // Much on the page moves while a cast runs (the player follows the TV); only a different sound or picture counts
    const now = signatures();
    if (now.sound === null) now.sound = castSignature.sound;   // still loading: the poll looks again
    const key = JSON.stringify(now);
    if (key === pendingSignature) return;   // already waiting on it: other stirs must not put it off
    clearTimeout(changeTimer);
    if (now.sound === castSignature.sound && now.picture === castSignature.picture) {
        pendingSignature = null;
        if (!changing && held !== null) release();
        return;
    }
    pendingSignature = key;
    hold();
    changeTimer = setTimeout(applyChange, 600);
}

async function applyChange() {
    if (state.phase !== 'casting' || !stream) return;
    if (changing) { changeAgain = true; return; }
    changing = true;
    let loaded = false;
    try {
        const next = signatures();
        next.sound ??= castSignature.sound;
        const what = { sound: next.sound !== castSignature.sound, picture: next.picture !== castSignature.picture };
        castSignature = next;
        pendingSignature = null;
        feed?.reset();
        unhookRecording();
        const changed = await stream.change(what);
        hookRecording();
        feed?.reset();
        await reloadCast(changed.seconds, stream.segmentSeconds, changed.resume(state.time), songNames());
        loaded = true;
        // Loading starts the TV playing: it is paused again if the person had paused it, or another change is waiting
        if (held === false || changeAgain) await tvControl('pause');
        set({ seconds: changed.songSeconds, sound: soundLabel(changed), tv: 'loading' });
        if (changed.notice) showToast(`${changed.notice}. Casting the Synth instead`, 'info');
    } catch (error) {
        if (state.phase !== 'idle') hookRecording();
        if (state.phase !== 'idle') showToast(`Could not update the TV: ${error?.message || error}`, 'error');
    } finally {
        changing = false;
        if (changeAgain && state.phase === 'casting') {
            changeAgain = false;
            applyChange();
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
    changingSong = null;
    const waiting = state.phase === 'waiting';   // the reader already has its sound and transport back
    const done = dropScore();
    if (!waiting) handBack();
    set({ phase: 'idle', receiver: null, progress: 0, stage: '', tv: 'loading', time: 0, seconds: 0, sound: '', speed: 0 });
    if (stopTv) await stopCast().catch(() => {});
    await done;
}

// Another file is about to be opened: what is on the TV is let go of while the reader still has it
window.addEventListener('majestictab:file-loading', () => {
    if (state.phase === 'idle') return;
    changingSong ||= {
        file: castFile,
        tick: state.phase === 'casting' ? stream?.tickAt(state.time) : null,
        playing: state.tv === 'playing' || state.tv === 'buffering',
    };
    if (tvStarted) tvControl('pause');
    dropScore({ keepLayout: true });
    set({ phase: 'waiting', stage: '', sound: '', speed: 0 });
});

window.addEventListener('majestictab:file-loaded', async (event) => {
    if (state.phase === 'idle' || !changingSong) return;
    const file = event.detail?.file;
    const before = changingSong;
    changingSong = null;
    if (!/\.(gp|gp3|gp4|gp5|gpx)$/i.test(file?.name || '')) {
        // Nothing to draw: the reader is the person's again, and the TV waits for the next tab
        handBack();
        set({ phase: 'waiting' });
        showToast('The TV waits for a Guitar Pro tab. Stop casting in the View menu', 'info');
        return;
    }
    // The same tab loaded again (a change in the Guitar menu) goes on from its bar; another waits at its start to be played
    const same = file === before.file;
    set({ phase: 'rendering' });
    try {
        await castOpenScore(same ? { tick: before.tick, playing: before.playing } : { tick: 0, playing: false });
    } catch (error) {
        if (error?.name === 'AbortError') return;
        showToast(`Could not cast this tab: ${error?.message || error}`, 'error');
        endCast(true);
    }
});
