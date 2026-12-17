// castTransport.js
// Thin wrapper over the Rust side of Cast to TV (build/tauri/src-tauri/src/cast.rs). Only the native apps can cast: a
// browser cannot browse the network for TVs or serve a file to one.

import { audioMessage } from '../audioSync/stemSplit.js';
import { awaitLocalNetwork } from '../jam/jamTransport.js';

const CHUNK = 4 * 1024 * 1024;

const tauri = () => window.__TAURI__ || null;
const invoke = (command, args) => tauri().core.invoke(command, args);

export const isCastNative = () => Boolean(tauri()?.core?.invoke && tauri()?.event?.listen);

/** Android filters multicast (mDNS) unless a MulticastLock is held; the same switch Jam mode uses. No-op elsewhere. */
export function setMulticastEnabled(on) {
    try { window.AndroidJam?.setMulticast?.(Boolean(on)); } catch (_) {}
}

/** The TVs on the network: `[{ id, name, model, addr, port }]`. */
export const discoverReceivers = async (timeoutMs = 3000) => {
    await awaitLocalNetwork();
    return invoke('cast_discover', { timeoutMs });
};

/** Hands the finished video to the app, in pieces, so it can be served to the TV. */
export async function sendVideo(bytes, onProgress = () => {}) {
    await invoke('cast_file_begin');
    for (let at = 0; at < bytes.length; at += CHUNK) {
        await invoke('cast_file_append', audioMessage(bytes.subarray(at, Math.min(bytes.length, at + CHUNK))));
        onProgress(Math.min(1, (at + CHUNK) / bytes.length));
    }
}

/** Serves the video, starts it on the TV and returns once the TV has accepted it. */
export const startCast = (receiver, seconds) => invoke('cast_start', { addr: receiver.addr, port: receiver.port, duration: seconds });

/** `pause`, `play` or `seek` (with `seconds`). */
export const controlCast = (action, seconds) => invoke('cast_control', { action, time: seconds ?? null });

/** Stops the TV's app (it goes back to its home screen) and removes the video. */
export const stopCast = () => invoke('cast_stop');

/** `{ state, time }` about once a second; state is loading, playing, paused, buffering, ended or lost. Returns the unlisten function. */
export async function onCastStatus(handler) {
    return tauri().event.listen('cast-status', (event) => handler(event.payload));
}
