// jamBridge.js
// Where audio meets Jam Mode: whether this device is hosting a session. Local audio files are never shared (the host's
// file cannot be sent to guests), so a hosting device is told so in the Audio File panel.

export const JAM_BRIDGE_EVENT = 'audiosync:jam';

let hosting = false;

export function setJamHosting(on) {
    if (hosting === Boolean(on)) return;
    hosting = Boolean(on);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(JAM_BRIDGE_EVENT));
}

export const isJamHosting = () => hosting;
