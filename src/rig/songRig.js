// songRig.js
// The rig that belongs to the open tab: the one saved with a library song (`rig.mrig` in its folder) or the one its
// pack carries, and which rig the person picked for it. Captures and files go through the app; rig.js shows them.

import { getCurrentFile } from '../main.js';
import { activePathId, getFolderLibrary } from '../folderLibraryPath.js';
import { getTabStorageId } from '../utils/sessionOverrides.js';
import { safeId } from '../looseStorage.js';
import { sha256 } from '../utils/sha256.js';
import { bundleOfPack, bundleOfRig, fromSpecRig, fromTone, readRigFile, writeRigFile } from './rigFile.js';

const invoke = (command, args) => window.__TAURI__.core.invoke(command, args);

export const readCapture = async (name) => new Uint8Array(await invoke('rig_capture_read', { name }));

/** Keeps a bundle's captures on this device and gives its rigs as the app's. */
export async function adopt(bundle, blankFor) {
    const names = new Map();
    for (const [path, bytes] of bundle.captures) {
        names.set(path, await invoke('rig_capture_write', { name: path.slice(path.lastIndexOf('/') + 1), data: Array.from(bytes) }));
    }
    const skipped = [];
    const rigs = bundle.rigs.map((spec) => ({ ...fromSpecRig(spec, (p) => names.get(p), blankFor(spec), skipped), tones: spec.tones.length }));
    return { rigs, skipped };
}

/** One sound from a bundle as a preset of the app's, keeping only its own capture and cabinet. */
export async function adoptPreset(bundle, tone, fallbackName) {
    const names = new Map();
    for (const path of [tone.amp?.path, tone.cab?.path]) {
        const bytes = bundle.captures.get(path);
        if (bytes) names.set(path, await invoke('rig_capture_write', { name: path.slice(path.lastIndexOf('/') + 1), data: Array.from(bytes) }));
    }
    const skipped = [];
    return { preset: fromTone(tone, fallbackName, (p) => names.get(p), skipped), skipped };
}

const pickKey = () => {
    const id = getTabStorageId(getCurrentFile());
    return id ? `majestictab_rig_song_${safeId(id)}` : null;
};

/** What was chosen for this tab: a rig's id, 'song' (the one it came with), 'current', or nothing yet. */
export function readPick() {
    try { return localStorage.getItem(pickKey()); } catch { return null; }
}

export function writePick(value) {
    const key = pickKey();
    if (!key) return;
    try {
        if (value) localStorage.setItem(key, value);
        else localStorage.removeItem(key);
    } catch { /* storage can be blocked */ }
}

/** The open tab, as one value that changes with it. */
export const tabKey = () => `${activePathId() || ''}|${getTabStorageId(getCurrentFile()) || ''}`;

/** The open tab's bundle and where it came from, or null. */
export async function findSongRig() {
    const path = activePathId();
    if (path) return getFolderLibrary().songRig(path);
    const file = getCurrentFile();
    const opened = file && (await import('../mpak.js')).getOpenedMpak(file)?.opened;
    const bundle = opened ? await bundleOfPack(opened) : null;
    return bundle && { ...bundle, source: 'pack' };
}

/** The library song of the open tab, which can keep a rig, or null. */
export const songPath = () => activePathId();

export async function scoreHash() {
    const file = getCurrentFile();
    return file?.arrayBuffer ? sha256(new Uint8Array(await file.arrayBuffer())) : null;
}

/** Writes the song's own rig file. A null rig keeps only the tone changes, and stops a pack's rig coming back. */
export async function saveSongRig(path, rig, tones) {
    const bundle = rig ? await bundleOfRig(rig, readCapture, { tones }) : { rigs: [], captures: new Map(), tones };
    await getFolderLibrary().writeSongRig(path, await writeRigFile(bundle));
}

/** Takes the rig out of a song. Where its pack carries one too, an empty file is left so that one stays out. */
export async function removeSongRig(path) {
    const library = getFolderLibrary();
    await library.writeSongRig(path, null);
    if (await library.songRig(path)) await saveSongRig(path, null, []);
}

/** The bytes of a `.mrig` file with this rig, or with one of its presets. */
export async function exportRigBytes(rig, slot) {
    const slots = slot === undefined ? [0, 1, 2] : [slot];
    return writeRigFile(await bundleOfRig(rig, readCapture, { slots }));
}

export { readRigFile };
