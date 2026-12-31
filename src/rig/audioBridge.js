// audioBridge.js
// On Windows NAM Rig takes its output over, and nothing else is heard on it. When that is where the app plays, the app's
// sound is sent to the rig to be mixed in. Everything it plays goes through Web Audio or an audio element, so both are
// caught here rather than in each player: a connection to a context's speakers goes through a bus of this module's,
// which can be turned from the speakers to the rig.
//
// On macOS, iOS and Android the rig shares the output and nothing is sent: the same bus only turns the app's sound down.
//
// installAudioBridge() must run before any sound is made. setAudioBridge(address) turns the sending on, with null off;
// setAudioBridgeLevel(gain) sets how loud the sound plays, 1 being as it is.

import { getContext } from '../audioSync/decodedAudioSource.js';
import { isIOSDevice, isSilentChannelElement } from '../utils/iosAudioUnlock.js';

const SLOTS = 8;   // rig/src/backing.rs
const TAP_URL = new URL('./bridgeTap.worklet.js', import.meta.url);

let native = null;                    // the unpatched functions, once installed
const buses = new Map();              // context -> { bus, slot, tap }
const elements = new Set();           // audio elements that have played
const routed = new WeakSet();         // those already in a context
const held = new WeakSet();           // contexts the app has suspended itself
let worker = null;
let address = null;
let level = 1;

function busFor(context) {
    let entry = buses.get(context);
    if (!entry) {
        // Contexts that have closed give up their slots
        for (const old of buses.keys()) if (old.state === 'closed') buses.delete(old);
        entry = { bus: context.createGain(), tap: null, slot: null };
        entry.bus.gain.value = level;
        native.connect.call(entry.bus, context.destination);
        buses.set(context, entry);
        if (address) attach(context, entry);
    }
    return entry;
}

async function attach(context, entry) {
    const taken = new Set([...buses.values()].map((e) => e.slot));
    const slot = [...Array(SLOTS).keys()].find((i) => !taken.has(i));
    if (slot === undefined || entry.slot !== null) return;
    entry.slot = slot;
    try {
        // No device of its own, so the one the rig has taken cannot stop its clock
        await context.setSinkId({ type: 'none' });
        revive(context);
        await context.audioWorklet.addModule(TAP_URL);
        if (entry.slot !== slot || !worker) return;
        const tap = new AudioWorkletNode(context, 'rig-tap', {
            numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit',
        });
        const { port1, port2 } = new MessageChannel();
        tap.port.postMessage(null, [port1]);
        worker.postMessage({ slot, rate: context.sampleRate }, [port2]);
        native.disconnect.call(entry.bus);
        native.connect.call(entry.bus, tap);
        // The tap is silent; the connection is what keeps it running
        native.connect.call(tap, context.destination);
        entry.tap = tap;
    } catch (error) {
        console.warn('[Rig] could not take a sound:', error);
    }
}

function detach(context, entry) {
    entry.slot = null;
    if (entry.tap) {
        entry.tap.port.postMessage('stop');
        native.disconnect.call(entry.bus);
        native.disconnect.call(entry.tap);
        native.connect.call(entry.bus, context.destination);
        entry.tap = null;
    }
    if (context.state !== 'closed') context.setSinkId('').then(() => revive(context)).catch(() => {});
}

/** A context whose device the rig takes reports an error and suspends; this starts it again unless the app had. */
function revive(context) {
    if (!held.has(context) && context.state !== 'closed') native.resume.call(context).catch(() => {});
}

/** An element plays to a device of its own, so it is brought into a context, where it stays. */
function route(element) {
    if (routed.has(element)) return;
    try {
        const context = getContext();
        context.createMediaElementSource(element).connect(context.destination);
        context.resume().catch(() => {});
    } catch {
        routed.add(element);   // already in a context of its player's
    }
}

export function installAudioBridge() {
    // An iPad also calls itself a Mac, and has touch
    const mac = /Mac/i.test(navigator.platform) && !navigator.maxTouchPoints;
    const windows = /Win/i.test(navigator.platform) && !!window.AudioContext?.prototype.setSinkId;
    if (native || !window.__TAURI__ || !(mac || windows || isIOSDevice() || window.AndroidRig)) return;
    const node = AudioNode.prototype;
    const { createMediaElementSource } = AudioContext.prototype;
    const { play } = HTMLMediaElement.prototype;
    const { resume, suspend } = AudioContext.prototype;
    native = { connect: node.connect, disconnect: node.disconnect, resume };
    AudioContext.prototype.resume = function () {
        held.delete(this);
        return resume.call(this);
    };
    AudioContext.prototype.suspend = function () {
        held.add(this);
        return suspend.call(this);
    };

    const throughBus = (from, to) => to instanceof AudioDestinationNode && from.context instanceof AudioContext;
    node.connect = function (to, ...rest) {
        if (!throughBus(this, to)) return native.connect.call(this, to, ...rest);
        native.connect.call(this, busFor(this.context).bus, ...rest);
        return to;
    };
    node.disconnect = function (to, ...rest) {
        if (to === undefined) return native.disconnect.call(this);
        return native.disconnect.call(this, throughBus(this, to) ? busFor(this.context).bus : to, ...rest);
    };
    AudioContext.prototype.createMediaElementSource = function (element) {
        const source = createMediaElementSource.call(this, element);
        routed.add(element);
        return source;
    };
    HTMLMediaElement.prototype.play = function () {
        // The silent channel holds the Now Playing entry and makes no sound to turn down
        if (this instanceof HTMLAudioElement && !isSilentChannelElement(this)) {
            elements.add(this);
            if (address || level !== 1) route(this);
        }
        return play.call(this);
    };
}

/** Call before the rig starts: an element still playing to the device when it is taken stalls for good. */
export function prepareAudioBridge() {
    if (!native) return;
    for (const element of elements) {
        // One that has let go of its file is finished with
        if (element.getAttribute('src')) route(element);
        else elements.delete(element);
    }
}

export function setAudioBridgeLevel(next) {
    if (!native || next === level) return;
    level = next;
    if (level !== 1) prepareAudioBridge();
    for (const [context, { bus }] of buses) if (context.state !== 'closed') bus.gain.value = level;
}

export function setAudioBridge(next) {
    if (!native || next === address) return;
    for (const [context, entry] of buses) detach(context, entry);
    worker?.terminate();
    worker = null;
    address = next;
    if (!address) return;
    worker = new Worker(new URL('./bridgeWorker.js', import.meta.url));
    worker.postMessage({ address });
    prepareAudioBridge();
    for (const [context, entry] of buses) if (context.state !== 'closed') attach(context, entry);
}
