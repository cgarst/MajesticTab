// castServer.js
// Casting from a browser on a server container: this page draws the video as the app does, and the server finds the TV and
// serves it (build/tauri/server/src/tv.rs). castTransport.js sends its calls here; castSession.js is the same as in the app.
// The server's word (the pieces the TV wants, what it is doing) is asked for, and a page that stops asking loses the TV.

import { showToast } from '../utils/toast.js';

const POLL_MS = 300;
const LOST_AFTER = 30;   // unanswered asks in a row, about ten seconds

let cast = '';   // this page's name for its cast, while it has one
let segmentHandler = null;
let statusHandler = null;

const remote = () => window.__MT_REMOTE__.tv;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const discoverReceivers = () => remote().find();

export async function onSegment(handler) {
    segmentHandler = handler;
    return () => { if (segmentHandler === handler) segmentHandler = null; };
}

export async function onStatus(handler) {
    statusHandler = handler;
    return () => { if (statusHandler === handler) statusHandler = null; };
}

async function listen(mine) {
    let taken = false;   // the server has this cast, so no longer having it means it is gone
    let said = 0;
    let failed = 0;
    while (cast === mine) {
        try {
            const answer = await remote().events(mine);
            failed = 0;
            if (cast !== mine) return;
            if (answer.mine) {
                taken = true;
                for (const key of answer.wanted) segmentHandler?.(key);
                if (answer.status && answer.status.said !== said) {
                    said = answer.status.said;
                    statusHandler?.({ state: answer.status.state, time: answer.status.time });
                }
            } else if (taken) {
                showToast('The server no longer casts for this tab', 'info');
                statusHandler?.({ state: 'ended', time: 0 });
                return;
            }
        } catch (error) {
            console.warn('[Cast] the server did not say what the TV does:', error);
            if (++failed === LOST_AFTER) statusHandler?.({ state: 'lost', time: 0 });
        }
        await sleep(POLL_MS);
    }
}

export async function start(receiver, duration, segment, song) {
    cast = crypto.randomUUID();
    const asked = remote().ask('start', { cast, id: receiver.id, duration, segment, ...song });
    listen(cast);   // the TV asks for its first pieces before the start is answered
    await asked;
}

export async function put(key, bytes) {
    if (cast) await remote().put(cast, key, bytes);
}

export const reload = (duration, segment, resume, song) => remote().ask('reload', { cast, duration, segment, resume, ...song });

export const control = (action, seconds) => remote().ask('control', { cast, action, time: seconds ?? null });

export async function stop() {
    const mine = cast;
    cast = '';
    if (mine) await remote().ask('stop', { cast: mine });
}

// The video is drawn here: a tab that is closed or left takes the TV with it
window.addEventListener('pagehide', () => {
    if (cast) window.__MT_REMOTE__?.tv.leave(cast);
    cast = '';
});
