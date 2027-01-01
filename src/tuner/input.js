// input.js
// What the tuner listens to: NAM Rig's own input while the rig runs, else the interface NAM Rig is set to, else the
// microphone.

// The browser's call processing treats a sustained note as noise and pumps its level, so the tuner asks for none of it
const MIC_CONSTRAINTS = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/** The rate of the samples a running rig gives. */
export const RIG_RATE = 48000;

// A browser may end a device's label with its USB ids
const plain = (name) => name.toLowerCase().replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/, '').trim();

/** The browser's input for a device NAM Rig names, or undefined. */
export function matchInput(devices, name) {
    const want = plain(name);
    const inputs = devices.filter((d) => d.kind === 'audioinput' && d.label && !['default', 'communications'].includes(d.deviceId));
    return inputs.find((d) => plain(d.label) === want)
        || inputs.find((d) => plain(d.label).includes(want) || want.includes(plain(d.label)));
}

/** The running rig's newest samples, or null when the rig is off or there is none. */
export async function rigSamples() {
    if (!window.__TAURI__?.core) return null;
    try {
        const bytes = new Uint8Array(await window.__TAURI__.core.invoke('rig_listen'));
        return bytes.length ? new Float32Array(bytes.buffer) : null;
    } catch {
        return null; // a build without the rig
    }
}

/** Opens the capture: `rig` is `{ name, channel }` or null. Gives the stream and the channel to hear. */
export async function openInput(rig) {
    const { mediaDevices } = navigator;
    const microphone = () => mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS });
    // Devices have names only once one of them has been allowed
    const stream = await microphone();
    const found = rig && matchInput(await mediaDevices.enumerateDevices(), rig.name);
    if (!found) return { stream, channel: 0 };
    stream.getTracks().forEach((t) => t.stop());
    try {
        const audio = { ...MIC_CONSTRAINTS, deviceId: { exact: found.deviceId }, channelCount: { ideal: Math.max(2, rig.channel + 1) } };
        return { stream: await mediaDevices.getUserMedia({ audio }), channel: rig.channel };
    } catch (error) {
        console.warn('[tuner] NAM Rig\'s input could not be opened:', error);
        return { stream: await microphone(), channel: 0 };
    }
}

/** Which inputs are plugged in, to tell a change of them from other device events. */
export async function inputList() {
    const devices = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []);
    return (devices || []).filter((d) => d.kind === 'audioinput').map((d) => d.deviceId).sort().join();
}
