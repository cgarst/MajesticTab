// castTransport.js
// Thin wrapper over the Rust side of Cast to TV: the app's commands (build/tauri/src-tauri/src/cast.rs), or a server
// container's requests (castServer.js). A browser on its own cannot browse the network for TVs or serve a stream to one.

import { audioMessage } from '../audioSync/stemSplit.js';
import { awaitLocalNetwork } from '../jam/jamTransport.js';
import * as server from './castServer.js';
import { controlAirPlay, isAirPlayActive, onAirPlayStatus, reloadAirPlay, startAirPlay, stopAirPlay } from './castAirPlay.js';

const tauri = () => window.__TAURI__ || null;
const invoke = (command, args) => tauri().core.invoke(command, args);

const isApp = () => Boolean(tauri()?.core?.invoke && tauri()?.event?.listen);

let fromServer = false;
/** Whether a server container takes this page's video to the TV; known once findCastTransport has asked. */
export const castsFromServer = () => fromServer;

export async function findCastTransport() {
    if (isApp() || !window.__MT_REMOTE__) return;
    try { fromServer = (await window.__MT_REMOTE__.can()).cast === 'browser'; } catch (error) { console.warn('[Cast] what the host can do is unknown:', error); }
}

/** Whether this page can put a video of its own on a TV. */
export const isCastNative = () => isApp() || fromServer;

/** Android filters multicast (mDNS) unless a MulticastLock is held; the same switch Jam mode uses. No-op elsewhere. */
export function setMulticastEnabled(on) {
    try { window.AndroidJam?.setMulticast?.(Boolean(on)); } catch (_) {}
}

/** The TVs on the network: `[{ id, name, model, addr, port }]`. */
let searchedBefore = false;
export const discoverReceivers = async (timeoutMs = 3000) => {
    if (fromServer) return server.discoverReceivers();
    await awaitLocalNetwork();
    // iOS asks for the local network when the first search starts and holds its answers back until the person has approved, so
    // that search comes back empty (or refused) even where TVs are plentiful. The first search of a session therefore runs again.
    const first = !searchedBefore;
    searchedBefore = true;
    let found = [];
    try {
        found = await invoke('cast_discover', { timeoutMs });
    } catch (error) {
        if (!first) throw error;
    }
    if (found.length || !first) return found;
    return invoke('cast_discover', { timeoutMs: Math.max(timeoutMs, 4000) });
};

/** Hands the app a drawn piece of the stream (`init`, `seg0`, `seg1`, ...) to serve to the TV. */
export async function putSegment(key, bytes) {
    if (fromServer) return server.put(key, bytes);
    const body = audioMessage(bytes);
    if (body instanceof Uint8Array) {
        // The name leads the bytes: one length byte, the name, then the piece (a header would not reach the app)
        const name = new TextEncoder().encode(key);
        const message = new Uint8Array(1 + name.length + bytes.length);
        message[0] = name.length;
        message.set(name, 1);
        message.set(bytes, 1 + name.length);
        await invoke('cast_segment_put', message);
    } else {
        await invoke('cast_segment_put', { ...body, key });
    }
}

/** Calls `handler(key)` when the TV asks for a piece the app does not have yet. Returns the unlisten function. */
export async function onCastSegment(handler) {
    if (fromServer) return server.onSegment(handler);
    return tauri().event.listen('cast-segment', (event) => handler(event.payload));
}

/**
 * Starts the stream on the TV and returns once the TV has accepted it. `seconds` is the song's length, `segment` each piece's,
 * `song` the `{ title, artist }` the TV and the phone's notification show.
 */
export function startCast(receiver, seconds, segment, song, media) {
    if (fromServer) return server.start(receiver, seconds, segment, song);
    // An AirPlay receiver is chosen in Apple's picker and played by the webview's own player; the stream is the same
    if (receiver.kind === 'airplay') return startAirPlay(seconds, segment, media);
    return invoke('cast_start', { addr: receiver.addr, port: receiver.port, duration: seconds, segment, ...song });
}

/** The sound changed: the stream has a new length and new pieces; the TV loads it again and goes to `resume` seconds. */
export const reloadCast = (seconds, segment, resume, song) => {
    if (fromServer) return server.reload(seconds, segment, resume, song);
    return isAirPlayActive()
        ? reloadAirPlay(seconds, segment, resume)
        : invoke('cast_reload', { duration: seconds, segment, resume, ...song });
};

/** `pause`, `play` or `seek` (with `seconds`). */
export const controlCast = (action, seconds) => {
    if (fromServer) return server.control(action, seconds);
    return isAirPlayActive()
        ? controlAirPlay(action, seconds)
        : invoke('cast_control', { action, time: seconds ?? null });
};

/** Stops the TV's app (it goes back to its home screen) and drops the drawn pieces. */
export async function stopCast() {
    if (fromServer) return server.stop();
    await stopAirPlay();
    return invoke('cast_stop');
}

/** `{ state, time }` about once a second; state is loading, playing, paused, buffering, ended, lost or failed. Returns the unlisten function. */
export async function onCastStatus(handler) {
    if (fromServer) return server.onStatus(handler);
    const off = await tauri().event.listen('cast-status', (event) => handler(event.payload));
    const offAirPlay = onAirPlayStatus(handler);
    return () => { off(); offAirPlay(); };
}
