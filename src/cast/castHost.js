// castHost.js
// The desktop app's side of casting over remote access (castRemote.js in the browser, web_host.rs between them). The browser is a
// remote control: this app finds the TVs, opens the song the browser names, casts it as it does its own, and says how it goes.

import { discoverReceivers, setMulticastEnabled } from './castTransport.js';
import { castSupported, castTick, endCast, isCasting, onCastChange, startCasting } from './castSession.js';
import { interceptTransport, jamPlayerControl } from '../gpProcessor/gpPlayer.js';
import { applyGpTrackSelection, gpState } from '../gpProcessor/gpHandler.js';

const LOAD_MS = 60_000;
const RENDER_MS = 10_000;
const REPORT_MS = 300;

let cast = { phase: 'idle', receiver: null, progress: 0, stage: '', tv: 'loading', time: 0, seconds: 0, sound: '', speed: 0 };
let receivers = [];
let found = null;      // { req, receivers, error }: the answer to the last search
let asked = null;      // { req, error }: the last request to cast
let opening = null;    // the receiver, while the song is being opened and casting has not begun
let queue = Promise.resolve();
const listeners = new Set();
const changed = () => listeners.forEach((fn) => fn());

export const onCastHostChange = (fn) => {
    listeners.add(fn);
    if (listeners.size === 1) onCastChange((s) => { cast = s; changed(); });
};

/** What a browser is told. */
export function castHostState() {
    const file = gpState.currentFile;
    return {
        ...cast,
        ...(opening ? { phase: 'rendering', receiver: opening, stage: 'Opening the song', progress: 0 } : {}),
        receiver: opening || cast.receiver ? { name: (opening || cast.receiver).name } : null,
        tick: cast.phase === 'casting' ? castTick() : null,
        songId: file?.librarySongId || null,
        tabId: file?.tabId || null,
        found,
        asked,
    };
}

const isOpen = (songId, tabId) => Boolean(window.gpApi?.score) && gpState.currentFile?.librarySongId === songId
    && (!tabId || gpState.currentFile?.tabId === tabId);

async function openSong(songId, tabId) {
    if (isOpen(songId, tabId)) return;
    const { openLibraryTab } = await import('../libraryModal.js');
    let done;
    const loaded = new Promise((resolve, reject) => {
        const onLoaded = (event) => { if (event.detail?.file?.librarySongId === songId) done(); };
        const timer = setTimeout(() => { done(); reject(new Error('The computer could not open the song')); }, LOAD_MS);
        done = () => { clearTimeout(timer); window.removeEventListener('majestictab:file-loaded', onLoaded); resolve(); };
        window.addEventListener('majestictab:file-loaded', onLoaded);
    });
    if (!await openLibraryTab(songId, tabId)) { done(); throw new Error('The computer does not have this song'); }
    await loaded;
    if (!window.gpApi?.score) throw new Error('Only a Guitar Pro tab can be cast');
}

/** The browser's tracks and count-in, so the TV shows and sounds what the person set there. */
async function applyView({ tracks, metronome, countIn } = {}) {
    if (typeof metronome === 'boolean') jamPlayerControl.setMetronome(metronome);
    if (countIn !== undefined) jamPlayerControl.setCountIn(countIn);
    const api = window.gpApi;
    if (!tracks?.length || !api) return;
    const shown = (api.tracks || []).map((t) => t.index);
    if (shown.length === tracks.length && tracks.every((i) => shown.includes(i))) return;
    const drawn = new Promise((resolve) => {
        const off = api.postRenderFinished.on(() => { off(); resolve(); });
        setTimeout(resolve, RENDER_MS);
    });
    applyGpTrackSelection(tracks);
    await drawn;
}

async function search(req) {
    setMulticastEnabled(true);
    try {
        if (!await castSupported()) throw new Error('This computer cannot cast');
        receivers = await discoverReceivers(3000);
        found = { req, receivers: receivers.map(({ id, name, model }) => ({ id, name, model })), error: '' };
    } catch (error) {
        console.warn('[Cast] the search for a browser failed:', error);
        found = { req, receivers: [], error: 'The computer could not search its network' };
    }
    setMulticastEnabled(false);
}

async function start({ req, receiverId, songId, tabId, view }) {
    asked = { req, error: '' };
    try {
        const receiver = receivers.find((r) => r.id === receiverId);
        if (!receiver) throw new Error('Search for the TV again');
        if (isCasting()) await endCast(true);
        opening = receiver;
        changed();
        await openSong(songId, tabId);
        await applyView(view);
        opening = null;
        await startCasting(receiver);
    } catch (error) {
        asked = { req, error: error?.message || String(error) };
    }
    opening = null;
}

async function run(ask) {
    switch (ask?.action) {
        case 'discover': await search(ask.req); break;
        case 'start': await start(ask); break;
        // The browser opened another tab: it goes on the TV, as opening one here would
        case 'song':
            if (!isCasting()) break;
            await openSong(ask.songId, ask.tabId);
            await applyView(ask.view);
            break;
        case 'view': if (isCasting()) await applyView(ask.view); break;
        default: break;
    }
}

/** A browser's request. */
export async function castHostRequest(ask) {
    // Transport is not queued behind a song that is still opening
    if (ask?.action === 'stop') await endCast(true);
    else if (ask?.action === 'toggle') interceptTransport('playPause');
    else if (ask?.action === 'seekMs') interceptTransport('seekMs', { timeMs: Number(ask.timeMs) || 0 });
    else if (ask?.action === 'seekTick') interceptTransport('seekTick', { tick: Number(ask.tick) || 0 });
    else queue = queue.then(() => run(ask)).catch((error) => console.warn('[Cast] a browser request failed:', error)).then(changed);
    await queue;
}

/** Hands `report` the state whenever it changes, at most every REPORT_MS. */
export function reportCastHost(report) {
    let timer = 0;
    const send = () => { timer ||= setTimeout(() => { timer = 0; report(castHostState()); }, REPORT_MS); };
    onCastHostChange(send);
    send();
    return send;
}
