// castRemote.js
// Casting from a browser on remote access: the computer draws and casts (castHost.js), and this page is its remote control. It
// offers the picker and the cover (castUi.js) what castSession.js offers them in the app. The page's own player stays silent and
// follows the TV's place, so the bar and the transport keep working.

import { interceptTransport, jamPlayerControl, setCastMuted, setTransportInterceptor, synthPlayerState } from '../gpProcessor/gpPlayer.js';
import { gpState } from '../gpProcessor/gpHandler.js';
import { pauseRealAudio } from '../audioSync/realAudioController.js';
import { setTvTransport } from '../utils/navigationUtils.js';
import { showToast } from '../utils/toast.js';

const POLL_MS = 700;
const ANSWER_MS = 20_000;
const DRIFT_TICKS = 960;   // a quarter note

const IDLE = { phase: 'idle', receiver: null, progress: 0, stage: '', tv: 'loading', time: 0, seconds: 0, sound: '', speed: 0 };
let state = IDLE;
let waiting = null;    // { req, receiver, until }: asked to cast, not yet taken up by the computer
let mine = '';         // the request this page made, whose failure it reports
let polling = false;
let held = false;      // this page's player is handed to the TV
let sentView = '';
const listeners = new Set();

const remote = () => window.__MT_REMOTE__;
const newRequest = () => crypto.randomUUID();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (ask) => remote().castRun(ask).catch((error) => showToast(`The computer did not answer: ${error.message || error}`, 'error'));

export const isCasting = () => state.phase !== 'idle';
export const castSupported = async () => true;
export function onCastChange(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
}

/** This page's tab as the computer can open it: only a song in the library. */
function song() {
    const file = gpState.currentFile;
    return window.gpApi?.score && file?.librarySongId ? { songId: file.librarySongId, tabId: file.tabId || null } : null;
}

const view = () => ({
    tracks: (window.gpApi?.tracks || []).map((t) => t.index),
    metronome: Boolean(synthPlayerState.metronomeEnabled),
    countIn: synthPlayerState.countInMode,
});

function transport(action, payload) {
    if (!held) return false;
    if (action === 'playPause') run({ action: 'toggle' });
    else if (action === 'seekMs') { jamPlayerControl.seekMs(payload.timeMs); run({ action, timeMs: payload.timeMs }); }
    else if (action === 'seekTick') { jamPlayerControl.seekTick(payload.tick); run({ action, tick: payload.tick }); }
    else if (action === 'speed') showToast('The tempo cannot change while casting', 'info');
    else return false;
    return true;
}

function hold(on) {
    if (held === on) return;
    held = on;
    jamPlayerControl.pause();
    pauseRealAudio();
    setCastMuted(on);
    document.body.classList.toggle('casting', on);
    setTransportInterceptor(on ? transport : null);
    if (!on) { setTvTransport(null); sentView = ''; }
}

function set(next) {
    state = next;
    hold(state.phase !== 'idle');
    if (held) setTvTransport({ playing: state.tv === 'playing' || state.tv === 'buffering', busy: state.phase !== 'casting' || Boolean(state.stage) || state.tv === 'loading' });
    for (const cb of listeners) { try { cb(state); } catch (e) { console.error('[Cast]', e); } }
}

/** What the computer said, made this page's. */
function apply(said) {
    if (waiting) {
        if (said?.asked?.req !== waiting.req) {
            if (Date.now() < waiting.until) return;
            showToast('The computer did not answer', 'error');
            waiting = null;
            set(IDLE);
            return;
        }
        waiting = null;
    }
    if (mine && said?.asked?.req === mine && said.asked.error) {
        mine = '';
        showToast(said.asked.error, 'error');
    }
    if (!said?.phase || said.phase === 'idle') { if (isCasting()) set(IDLE); return; }
    set({ ...IDLE, ...said });
    const open = song();
    if (!open || said.phase !== 'casting' || said.songId !== open.songId) return;
    if (said.tick !== null && Math.abs(jamPlayerControl.snapshot().tick - said.tick) > DRIFT_TICKS) jamPlayerControl.seekTick(said.tick);
    // The tracks or count-in changed here: the TV follows
    const now = JSON.stringify(view());
    if (sentView && sentView !== now) run({ action: 'view', view: view() });
    sentView = now;
}

async function poll() {
    if (polling) return;
    polling = true;
    do {
        try { apply(await remote().castState()); } catch (error) { console.warn('[Cast] the computer did not say what the TV does:', error); }
        if (isCasting()) await sleep(POLL_MS);
    } while (isCasting());
    polling = false;
}

/** Takes up a cast that is already running (the computer's, or one this page left behind). */
export const lookForCast = () => { poll(); };

export async function discoverReceivers() {
    const req = newRequest();
    await remote().castRun({ action: 'discover', req });
    for (const until = Date.now() + ANSWER_MS; Date.now() < until; await sleep(POLL_MS)) {
        const found = (await remote().castState())?.found;
        if (found?.req !== req) continue;
        if (found.error) throw new Error(found.error);
        return found.receivers;
    }
    throw new Error('The computer did not answer');
}

export async function startCasting(receiver) {
    const open = song();
    if (!open) throw new Error(window.gpApi?.score ? 'Save the tab to the library to cast it from a browser' : 'Open a Guitar Pro tab to cast it');
    const req = newRequest();
    mine = req;
    waiting = { req, receiver, until: Date.now() + ANSWER_MS };
    sentView = JSON.stringify(view());
    set({ ...IDLE, phase: 'rendering', receiver: { name: receiver.name }, stage: 'Asking the computer' });
    try {
        await remote().castRun({ action: 'start', req, receiverId: receiver.id, view: view(), ...open });
    } catch (error) {
        waiting = null;
        set(IDLE);
        throw error;
    }
    poll();
}

export async function endCast() {
    if (!isCasting()) return;
    waiting = null;
    mine = '';
    set(IDLE);
    await run({ action: 'stop' });
}

window.addEventListener('majestictab:file-loaded', () => {
    const open = song();
    if (!isCasting() || !open) return;
    sentView = JSON.stringify(view());
    run({ action: 'song', view: view(), ...open });
});
