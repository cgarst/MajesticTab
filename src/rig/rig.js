// rig.js
// The guitar rig (the native app on Linux, Windows, macOS and iOS): live guitar through amp captures and pedals. The audio runs in Rust
// (build/tauri/src-tauri/src/rig.rs); this is its screen and its settings, which stay on this device.

import { prepareAudioBridge, setAudioBridge, setAudioBridgeLevel } from './audioBridge.js';
import { isIOSDevice, setAudioSessionCapture } from '../utils/iosAudioUnlock.js';
import { appLog } from '../utils/appLog.js';
import { createRigHealth } from './health.js';
import { openFileInput } from '../utils/iosPick.js';
import { setScreenAwake } from '../utils/screenAwake.js';
import { fretboardController } from '../fretboard/fretboardController.js';
import { getAudioSyncSession, getScoreContext } from '../audioSync/audioSyncController.js';
import { tickToScoreMs } from '../audioSync/scorePositions.js';
import { getAudioLatencyMs, isSynthPlaying } from '../gpProcessor/gpPlayer.js';
import { getTabStorageId } from '../utils/sessionOverrides.js';
import { safeId } from '../looseStorage.js';
import { describeTrack, mainPart, ranges } from './toneMap.js';
import { toneChangesOf, withToneChanges } from './rigFile.js';
import { rigPrint, syncRigs } from './rigLibrary.js';
import { cabOfCapture } from './gear.js';
import { SAMPLE_IDS, sampleRigs } from './samples.js';
import { getFolderLibrary } from '../folderLibraryPath.js';
import { clearScoreMarks, drawScoreMarks } from './scoreMarks.js';
import { adopt, adoptPreset, exportRigBytes, readCapture, findSongRig, readPick, readRigFile, removeSongRig, saveSongRig, scoreHash, songPath, tabKey, writePick } from './songRig.js';
import { showToast } from '../utils/toast.js';
import { addRig, chooseRig, isEdited, readRigs, removeRig, renameRig, revertRig, saveRig, storedRig } from './rigs.js';
import { PEDALS, PRESET_KNOBS } from './pedals.js';
import { getTabAdaptPref } from '../utils/tabAdapter.js';
import { isAsio, rigHtml, powerHtml, shown, systemOf, turn, volumeText } from './rigView.js';

const STORE = 'majestictab_rig';
// The dock's Full band | Backing | Guitars buttons, by part
const PART_BUTTONS = { full: 'dockFullBandBtn', backing: 'dockBackingBtn', solo: 'dockSoloBtn' };
// While the rig is on: what the dock plays, and how loud it is beside the guitar
const WHILE_ON = { part: 'backing', backingDb: -9 };
const $ = (id) => document.getElementById(id);
const invoke = (command, args) => window.__TAURI__.core.invoke(command, args);

function pedal(type) {
    return { type, on: true, ...Object.fromEntries(PEDALS[type].knobs.map((k) => [k.key, k.value])) };
}

function preset(name, post) {
    return { name, nam: '', gate_db: -60, input_db: 0, level_db: 0, pre: [], post };
}

function defaults() {
    return {
        presets: [preset('Clean', [pedal('reverb')]), preset('Rhythm', []), preset('Lead', [pedal('delay')])],
        active: 0,
        device: { input: '', output: '', channel: 0, buffer: 64 },
        background: '', // where the rest of the app's sound goes: '' with the rig, 'default', or an output's id
        calibration: { input_db: 0 },
        // What plays beside the guitar, and how loud: a mastered track leaves a guitar no room at full level
        ...WHILE_ON,
        auto: true
    };
}

function load() {
    try {
        return readRigs(JSON.parse(localStorage.getItem(STORE) || 'null'), defaults());
    } catch { /* unreadable: start again */ }
    return readRigs(null, defaults());
}

let settings = load();
// The rig the person chose for themselves; `settings.rig` is the one being heard, which a song can change
settings.current ||= settings.rigs[settings.rig].id;
// The open tab's own rig: { key, path, source: 'saved'|'pack', bundle, rig, sha, changes }, or null
let song = null;
let songKey = null;
let songTimer = 0;
// The tab whose dock the rig has set: { key, part, before }, `before` being what to go back to
let dockSet = null;
// Unsaved turns of a song's rig, by tab, so that another tab and back does not lose them
const songDrafts = new Map();
let running = false;
let view = 'presets'; // 'presets' | 'song' | 'sound'
let openPedal = null; // 'pre.0': the pedal showing its knobs in the narrow chain
let menu = false; // the open menu: 'add' pedal, or more actions for the 'rig' or the 'preset'
let naming = null; // the name being typed for the chosen rig
let deleting = false; // Delete was pressed once
let picking = null; // { bundle, sounds: [{ rig, tone }] }: an imported file with several sounds, one to be chosen
let drag = null; // a knob being turned: nothing is redrawn under it
let drawnWidth = 0;
let devices = { inputs: [], outputs: [] };
let semitones = 0;
let restarting = false;
const health = createRigHealth({ log: (line) => appLog('info', line) });
let message = '';
let shownQuiet = false;
let calibrating = false;
let latency = null; // the latency check while it is up: { step: 'ready' | 'listening', report, error }
// The engine takes about this long to bring the next amp in, so a change is asked for early
const LEAD_MS = 120;
let tone = null; // { score, track, map, timeline } for the open tab
let followed = null; // the preset the tab last asked for: a manual switch holds until the tab's next change
let followTimer = 0;
let shownTone = '';
let applyTimer = 0;
let pollTimer = 0;

/** Whether the song's own rig is the one being heard. */
const songInForce = () => Boolean(song?.rig) && (song.source === 'saved' || readPick() === 'song');

const rigIndex = (id) => settings.rigs.findIndex((r) => r.id === id);

/** Puts the right rig in the engine's hands for the open tab. */
function chooseForTab() {
    const picked = rigIndex(readPick());
    const own = rigIndex(settings.current);
    chooseRig(settings, picked >= 0 ? picked : own >= 0 ? own : settings.rig);
    if (songInForce()) settings.presets = song.rig.presets;
    followed = null;
    openPedal = null;
}

/** Another of the person's rigs was chosen: for this song when it had its own pick, else for good. */
function remember() {
    const { id } = settings.rigs[settings.rig];
    if (rigIndex(readPick()) >= 0) writePick(id);
    else settings.current = id;
}

/** Reads what the open tab has of its own, once per tab. */
function refreshSong(force = false) {
    const key = tabKey();
    if (key === songKey && !force) return Promise.resolve();
    songKey = key;
    return loadSong(key).catch((error) => console.warn('[rig] the song\'s rig could not be read:', error));
}

async function loadSong(key) {
    const before = settings.presets;
    if (song?.rig && isEdited(song.rig)) songDrafts.set(song.key, song.rig.presets);
    else if (song) songDrafts.delete(song.key);
    const found = await findSongRig();
    const sha = found ? await scoreHash() : null;
    if (key !== songKey) return;
    let rig = null;
    // Its captures are copied to this device only once the rig is wanted
    if (found?.rigs.length && (found.source === 'saved' || readPick() === 'song')) {
        rig = (await adopt({ ...found, rigs: found.rigs.slice(0, 1) }, () => defaults().presets)).rigs[0];
    }
    if (key !== songKey) return;
    if (rig) {
        saveRig(rig);
        if (songDrafts.has(key)) rig.presets = songDrafts.get(key);
    }
    song = found && { key, path: songPath(), source: found.source, bundle: found, rig, sha, changes: found.tones.find((t) => t.scoreSha256 === sha)?.changes };
    showExportRow();
    chooseForTab();
    if (song?.source === 'pack' && song.bundle.rigs.length && !readPick()) {
        showToast('This song comes with a NAM Rig', 'info', 8000, 'rig-song', { label: 'Show', onClick: openRigModal });
    }
    if (running && settings.presets !== before) apply();
    render();
}

/** The Include guitar rig switch beside the song's exports. */
function showExportRow() {
    const row = $('rigExportRow');
    if (!row) return;
    row.style.display = song?.bundle.rigs.length ? '' : 'none';
    $('rigExportInclude').checked = true;
}

/** The song's parts as one slot per bar: what was saved with it over the guess, and the corrections over both. */
function toneMapNow(current) {
    return song?.changes ? withToneChanges(current.map, song.changes) : current.map;
}

/** Writes what is being heard into the song's folder. */
async function writeSong(path, rig, sha = song?.sha) {
    const current = toneMap();
    const others = (song?.bundle.tones || []).filter((t) => t.scoreSha256 !== sha);
    const fixed = corrections();
    const changes = current && sha ? toneChangesOf(toneMapNow(current).map((b, i) => fixed[i + 1] ?? b.slot)) : song?.changes;
    await saveSongRig(path, rig, [...others, ...(changes && sha ? [{ scoreSha256: sha, changes }] : [])]);
}

/** The song's saved rig and tone changes go to its folder, once they settle. */
function keepSong() {
    if (!songInForce() || !song.path) return;
    const { path, sha } = song;
    const rig = storedRig(song.rig);
    clearTimeout(songTimer);
    songTimer = setTimeout(() => {
        writeSong(path, rig, sha).then(() => { if (song?.path === path) song.source = 'saved'; })
            .catch((error) => { message = `The song's rig was not saved: ${error}`; render(); });
    }, 600);
}

/** The rig whose presets are being turned: the song's own, else one of the person's. */
const rigNow = () => (songInForce() ? song.rig : settings.rigs[settings.rig]);

function saveEdits() {
    saveRig(rigNow());
    save();
    keepSong();
    render();
}

function resetEdits() {
    const rig = rigNow();
    revertRig(rig);
    if (rig === song?.rig) songDrafts.delete(song.key);
    settings.presets = rig.presets;
    openPedal = null;
    changed();
    render();
}

/** Save and Reset wake as soon as something is turned, also while a knob is held. */
function markEdited() {
    const edited = isEdited(rigNow());
    for (const b of document.querySelectorAll('#rigModalBody [data-rig-keep], #rigModalBody [data-rig-revert]')) b.disabled = !edited;
    document.querySelector('#rigModalBody .rig-edited')?.classList.toggle('setting-changed', edited);
}

async function saveToSong() {
    const path = songPath();
    if (!path) return;
    await writeSong(path, settings.rigs[rigIndex(settings.current)] || settings.rigs[settings.rig], await scoreHash());
    writePick(null);
    await refreshSong(true);
}

async function removeFromSong() {
    clearTimeout(songTimer);
    await removeSongRig(song.path);
    writePick(null);
    await refreshSong(true);
}

async function answerSong(answer) {
    if (answer === 'add') {
        const { rigs } = await adopt({ ...song.bundle, rigs: song.bundle.rigs.slice(0, 1) }, () => defaults().presets);
        addRig(settings, rigs[0].name, rigs[0].presets);
        writePick(settings.rigs[settings.rig].id);
    } else writePick(answer);
    await refreshSong(true);
    changed();
}

async function exportRig(slot) {
    const rig = songInForce() ? { name: song.rig.name, presets: settings.presets } : settings.rigs[settings.rig];
    const name = slot === undefined ? rig.name : `${rig.name} - ${rig.presets[slot].name}`;
    const bytes = await exportRigBytes(rig, slot);
    const { exportFileOut } = await import('../exportPdf.js');
    await exportFileOut(new Blob([bytes], { type: 'application/vnd.mrig+zip' }), `${name.replace(/[\\/:*?"<>|]/g, '_')}.mrig`);
}

/** Adds the rigs of a file. A file with one preset becomes a copy of the present rig with that preset in it. */
async function importRig(file) {
    const bundle = await readRigFile(new Uint8Array(await file.arrayBuffer()));
    if (!bundle.rigs.length) throw new Error('the file holds no rig');
    const present = settings.presets;
    const { rigs, skipped } = await adopt(bundle, (spec) => (spec.tones.length === 1 ? present : defaults().presets));
    for (const rig of rigs) addRig(settings, rig.name, rig.presets);
    writePick(null);
    settings.current = settings.rigs[settings.rig].id;
    chooseForTab();
    changed();
    render();
    showToast(skipped.length ? `Added to your rigs, without ${[...new Set(skipped)].join(', ')}` : `Added ${rigs.map((r) => r.name).join(', ')} to your rigs`, skipped.length ? 'warning' : 'success');
}

/** Puts a sound from a file into the selected preset: heard at once, kept by Save and undone by Reset. */
async function usePreset(bundle, tone) {
    picking = null;
    const slot = settings.active;
    const { preset, skipped } = await adoptPreset(bundle, tone, settings.presets[slot].name);
    settings.presets[slot] = preset;
    openPedal = null;
    changed();
    render();
    showToast(skipped.length ? `Imported ${preset.name}, without ${[...new Set(skipped)].join(', ')}` : `Imported ${preset.name}. Save keeps it.`, skipped.length ? 'warning' : 'success');
}

async function importPreset(file) {
    const bundle = await readRigFile(new Uint8Array(await file.arrayBuffer()));
    const sounds = bundle.rigs.flatMap((spec) => (spec.tones || []).filter(Boolean).map((tone) => ({ rig: spec.name, tone })));
    if (!sounds.length) throw new Error('the file holds no preset');
    if (sounds.length === 1) return usePreset(bundle, sounds[0].tone);
    picking = { bundle, sounds };
    render();
    document.querySelector('#rigModalBody [data-take]')?.focus();
}

function pickRigFile(read = importRig) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.mrig';
    input.addEventListener('change', () => {
        if (input.files[0]) read(input.files[0]).catch(failed('Could not import'));
    });
    openFileInput(input);
}

/** Takes an amp capture or a cabinet for a preset: the system's dialog, or on iOS and Android the document picker and a copy. */
function pickCapture(cab = false) {
    if (!isIOSDevice() && !window.AndroidRig) return invoke('rig_pick_capture', { cab });
    const kind = cab ? '.wav' : '.nam';
    return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        // Android knows no type for it, and would offer nothing
        if (!window.AndroidRig) input.accept = kind;
        input.addEventListener('change', async () => {
            const file = input.files[0];
            if (!file) return resolve(null);
            try {
                if (!file.name.toLowerCase().endsWith(kind)) throw new Error(cab ? 'Choose a .wav cabinet response' : 'Choose a .nam amp capture');
                const data = Array.from(new Uint8Array(await file.arrayBuffer()));
                resolve(await invoke('rig_capture_write', { name: file.name, data }));
            } catch (error) {
                reject(error);
            }
        });
        input.addEventListener('cancel', () => resolve(null));
        openFileInput(input);
    });
}

// Whether each capture includes its cabinet, by name, read once it is shown
const cabKinds = new Map();

function cabKind(name) {
    if (!name) return null;
    if (!cabKinds.has(name)) {
        cabKinds.set(name, null);
        readCapture(name).then((bytes) => {
            cabKinds.set(name, cabOfCapture(bytes));
            render();
        }).catch(() => cabKinds.delete(name));
    }
    return cabKinds.get(name);
}

const isBlank = (rig) => rig.name === 'My rig' && JSON.stringify(rig.presets) === JSON.stringify(defaults().presets);

/** Adds the sample rigs that are not there. With `first`, only in place of the untouched empty rig. */
async function addSamples(first = false) {
    const blank = () => settings.rigs.length === 1 && isBlank(settings.rigs[0]);
    if (first && (settings.samples || !blank())) return;
    const missing = SAMPLE_IDS.filter((id) => rigIndex(id) < 0);
    const rigs = await sampleRigs(missing, (name, bytes) => invoke('rig_capture_write', { name, data: Array.from(bytes) }), pedal);
    if (first && !blank()) return;
    const chosen = first ? rigs[0]?.id : settings.rigs[settings.rig].id;
    if (first) settings.rigs = [];
    for (const rig of rigs) {
        if (rigIndex(rig.id) >= 0) continue;
        // What it was made as: unchanged, it is left out of the library
        rig.sample = rigPrint(rig);
        saveRig(rig);
        settings.rigs.push(rig);
    }
    settings.samples = true;
    if (first) settings.current = chosen;
    chooseRig(settings, Math.max(0, rigIndex(chosen)));
    chooseForTab();
    save();
    render();
}

const firstSamples = () => addSamples(true).catch((error) => console.warn('[rig] the sample rigs could not be added:', error));

const failed = (what) => (error) => { message = `${what}: ${error.message || error}`; render(); };

function save() {
    const { presets, ...stored } = settings; // they are in `rigs`
    stored.rigs = settings.rigs.map(storedRig);
    try { localStorage.setItem(STORE, JSON.stringify(stored)); } catch { /* storage can be blocked */ }
    queueLibrary();
}

// ---- The rigs in the folder library ----------------------------------------

let libraryTimer = 0;
let libraryRun = Promise.resolve();

/** Brings the library's rigs and this device's into step, once, after a burst of changes. */
function queueLibrary() {
    clearTimeout(libraryTimer);
    libraryTimer = setTimeout(() => {
        libraryRun = libraryRun.then(syncLibrary).catch((error) => console.warn('[rig] the library\'s rigs could not be read:', error));
    }, 400);
}

async function syncLibrary() {
    const lib = getFolderLibrary();
    const context = lib?.enabled ? await lib.storeContext() : null;
    if (!context?.store) return;
    const factory = defaults().presets;
    const { changed: newer, removed, known } = await syncRigs(context.store, settings.rigs.map(storedRig), await context.kv.get('rigs') || {}, {
        toBytes: (rig) => exportRigBytes(rig),
        fromBytes: async (bytes) => {
            const bundle = await readRigFile(bytes);
            return bundle.rigs.length ? (await adopt({ ...bundle, rigs: bundle.rigs.slice(0, 1) }, () => factory)).rigs[0] : null;
        },
        isFactory: isBlank,
        isSample: (rig) => rig.sample === rigPrint(rig),
    });
    await context.kv.put('rigs', known);
    if (!newer.length && !removed.length) return;
    const chosen = settings.rigs[settings.rig].id;
    for (const { id, name, presets } of newer) {
        const mine = settings.rigs.find((r) => r.id === id);
        if (!mine) { settings.rigs.push({ id, name, presets }); saveRig(settings.rigs[settings.rigs.length - 1]); continue; }
        // Knobs turned and not yet saved stay as they are
        const turned = isEdited(mine) && mine.presets;
        Object.assign(mine, { name, presets });
        saveRig(mine);
        if (turned) mine.presets = turned;
    }
    const left = settings.rigs.filter((r) => !removed.includes(r.id));
    if (left.length) settings.rigs = left;
    const at = settings.rigs.findIndex((r) => r.id === chosen);
    settings.rig = at >= 0 ? at : 0;
    chooseForTab();
    save();
    render();
    if (running) apply();
}

function config() {
    const { presets, active, device, background, calibration } = settings;
    return { presets, active, device, background, calibration, transpose: semitones, backing_db: settings.backingDb };
}

/** On macOS, iOS and Android the page turns the app's sound down itself, when it plays where the guitar does. */
let turnDown = false;
const levelSound = () => setAudioBridgeLevel(turnDown ? 10 ** (Math.min(0, settings.backingDb) / 20) : 1);

/** Gives a running rig the backing's volume. */
function applyBacking() {
    levelSound();
    if (running) invoke('rig_backing', { db: settings.backingDb }).catch(() => {});
}

let androidAsking = null;

/** The inputs and outputs to choose from. Android's come from the activity. */
async function loadDevices() {
    const found = await invoke('rig_devices');
    devices = window.AndroidRig ? { ...found, ...JSON.parse(window.AndroidRig.devices()), android: true } : found;
}

/** The input NAM Rig is set to, by name, for the tuner; null when none is chosen or it is not plugged in. */
export async function rigInput() {
    const { input, channel } = settings.device;
    if (!input || !window.__TAURI__?.core) return null;
    const { inputs } = window.AndroidRig ? JSON.parse(window.AndroidRig.devices()) : await invoke('rig_devices');
    const name = inputs.find((d) => d.id === input)?.name;
    return name ? { name, channel } : null;
}

/** Android: asks for the microphone, and turns the chosen devices into AAudio's ids for them. */
async function androidDevice({ input, output }) {
    androidAsking ||= new Promise((resolve) => {
        window.__onAndroidRigPermission = resolve;
        window.AndroidRig.requestPermission();
    }).finally(() => { androidAsking = null; });
    if (!await androidAsking) throw 'Allow MajesticTab to use the microphone in the Settings app';
    const { inputs, outputs } = JSON.parse(window.AndroidRig.devices());
    // With nothing chosen, or the chosen one unplugged: the best input, and a USB output or the system's own
    const from = inputs.find((d) => d.id === input) || inputs[0];
    if (!from) throw "Plug your guitar's audio interface into this device";
    const to = outputs.find((d) => d.id === output) || outputs.find((d) => d.usb);
    return { input: from.device, output: to?.device || '' };
}

/** Android: whether the rig plays to a USB device with the media volume, which scales it, below full. */
function quietOutput() {
    if (!window.AndroidRig || window.AndroidRig.volumeFull()) return false;
    const { outputs } = JSON.parse(window.AndroidRig.devices());
    const { output } = settings.device;
    return Boolean((outputs.find((d) => d.id === output) || outputs.find((d) => d.usb))?.usb);
}

async function apply() {
    try {
        prepareAudioBridge();
        const wanted = config();
        if (window.AndroidRig) wanted.device = { ...wanted.device, ...await androidDevice(wanted.device) };
        const sound = await invoke('rig_apply', { config: wanted });
        setAudioBridge(sound.bridge);
        turnDown = sound.turn_down;
        levelSound();
        running = true;
        message = '';
        appLog('info', `rig applied: buffer ${wanted.device.buffer}, shift ${wanted.transpose}, preset ${wanted.active + 1} of ${wanted.presets.length}`);
        holdDevice(true);
    } catch (error) {
        message = String(error);
        appLog('warn', `rig could not start: ${message}`);
    }
    sync();
    render();
}

async function start() {
    health.reset();
    await firstSamples();
    await refreshSong();
    followTuning(); // the shift this song asks for, from the first note
    await apply();
}

/** Saves, and gives a running rig the change once the knob has stopped moving. */
function changed() {
    save();
    markEdited();
    clearTimeout(applyTimer);
    if (running) applyTimer = setTimeout(apply, 200);
}

async function stop() {
    clearTimeout(applyTimer);
    latency = null;
    appLog('info', 'rig off');
    health.reset();
    await invoke('rig_stop');
    setAudioBridge(null);
    turnDown = false;
    levelSound();
    running = false;
    holdDevice(false);
    sync();
    render();
}

/** A locked screen would stop a phone's rig, and on iOS the page's sound must share a session with the guitar. */
function holdDevice(on) {
    if (!isIOSDevice() && !window.AndroidRig) return;
    if (isIOSDevice()) setAudioSessionCapture(on, 'rig');
    setScreenAwake('rig', on);
}

function select(index, byHand = true) {
    if (!settings.presets[index] || (!byHand && index === settings.active)) return;
    if (index !== settings.active) openPedal = null;
    settings.active = index;
    if (byHand) save();
    if (running) invoke('rig_select', { preset: index });
    // While the tab switches, an open list in the other views is not redrawn
    if (byHand || view === 'presets') render();
}

// ---- Switching with the tab ------------------------------------------------

const mapKey = () => {
    const id = getTabStorageId(window.gpState?.currentFile);
    return id ? `majestictab_rig_map_${safeId(id)}` : null;
};

function corrections() {
    try { return JSON.parse(localStorage.getItem(mapKey()) || '{}'); } catch { return {}; }
}

function correct(next) {
    const key = mapKey();
    if (!key) return;
    try {
        if (Object.keys(next).length) localStorage.setItem(key, JSON.stringify(next));
        else localStorage.removeItem(key);
    } catch { /* storage can be blocked */ }
    followed = null;
    keepSong();
}

/** The guitar the reader is showing. Vocal parts are often written on strings too, so a guitar sound goes first. */
function shownGuitar(score) {
    const strings = (t) => t && !t.isPercussion && t.staves?.some((s) => !s.isPercussion && (s.tuning?.length || 0) >= 6);
    const sounds = (t) => strings(t) && (t.originalProgram ?? t.playbackInfo?.program) >= 24 && (t.originalProgram ?? t.playbackInfo?.program) <= 31;
    const shown = (window.gpApi?.tracks || []).filter(strings);
    return shown.find(sounds) || shown[0] || score.tracks?.find(sounds) || score.tracks?.find(strings) || null;
}

/** The tab's guitar parts. Vocals are often written on strings too, so guitar sounds are taken first. */
function guitarParts(score) {
    const strings = (score.tracks || []).filter((t) => !t.isPercussion && t.staves?.some((x) => !x.isPercussion && (x.tuning?.length || 0) >= 6));
    const guitars = strings.filter((t) => {
        const program = t.originalProgram ?? t.playbackInfo?.program;
        return program >= 24 && program <= 31;
    });
    return guitars.length ? guitars : strings;
}

/** The main part of the tab on screen, made from all its guitars. Null for no tab, or no guitar. */
function toneMap() {
    const score = fretboardController?.activeScore;
    if (!score || !fretboardController.isScoreAvailable) return null;
    if (tone?.score !== score) {
        const timeline = getScoreContext()?.timeline;
        const parts = guitarParts(score);
        if (!timeline || !parts.length) return null;
        tone = { score, timeline, map: mainPart(parts.map((t) => describeTrack(score, t))), guitars: parts.length };
        followed = null;
    }
    return tone;
}

const adaptSummary = () => window.gpState?.canvases?.[0]?.api?.score?._adaptSummary;
const soundChosen = () => getTabAdaptPref(window.gpState?.currentFile)?.method === 'sound';
/** The sections a pitch pedal is pressed for (Guitar, "Shift Frets"): the player's to do, only marked here. */
const pedalSections = () => (adaptSummary()?.pedal ? adaptSummary().sections : null);
/** The sections Guitar shifts the sound for, or null when it is shifted the same throughout. */
const shiftedSections = () => (soundChosen() ? adaptSummary()?.sections || null : null);

function setShift(shift) {
    if (shift === semitones) return;
    semitones = shift;
    if (running) appLog('info', `rig shift ${shift}`);
    if (running) invoke('rig_transpose', { semitones }).catch(() => {});
}

/**
 * Switches to what the tab wants where playback is, or where the cursor was put: the preset, and the shift of a section
 * that reaches below the guitar. The score says where, with the rig off too when its frets were rewritten for it.
 */
function followTab() {
    const current = toneMap();
    const api = window.gpApi;
    const sections = shiftedSections();
    const presets = running && settings.auto;
    if (!current || !api || (!presets && !sections)) return clearScoreMarks('rig');
    const recording = getAudioSyncSession()?.tickNow();
    const playing = recording != null || isSynthPlaying();
    const speed = Number(api.playbackSpeed) || 1;
    let ms = tickToScoreMs(current.timeline, recording ?? api.tickPosition);
    // The synth's position runs ahead of what is heard; a recording's is what is heard
    if (playing) ms += (LEAD_MS - (recording == null ? getAudioLatencyMs() : 0)) * speed;
    let bar = current.timeline.bars[0];
    for (const b of current.timeline.bars) {
        if (b.startMs > ms) break;
        bar = b;
    }
    if (!bar) return;
    const base = adaptSummary()?.soundShift || 0;
    let shifts = null;
    const pedal = pedalSections();
    if (sections || pedal) {
        shifts = current.map.map(() => base);
        for (const part of sections || pedal) shifts.fill(part.semitones, part.from, part.to + 1);
        if (running && sections) setShift(shifts[bar.barIndex] ?? base);
    }
    let slots = null;
    if (presets) {
        const fixed = corrections();
        slots = toneMapNow(current).map((b, i) => fixed[i + 1] ?? b.slot);
        const slot = slots[bar.barIndex];
        if (slot !== undefined && slot !== followed) {
            followed = slot;
            select(slot, false);
        }
    }
    drawScoreMarks({ by: 'rig', slots, shifts, pedal: Boolean(pedal), base, bar: bar.barIndex, active: settings.active, names: settings.presets.map((p) => p.name), pick: pickStretch });
}

/** A preset chosen on the score for one stretch of bars (counted from 0). */
function pickStretch(from, to, slot) {
    const next = corrections();
    for (let bar = from; bar <= to; bar++) next[bar + 1] = slot;
    correct(next);
    render();
}

/** The tab's parts and the preset each one plays, or null with no guitar tab open. */
function songParts() {
    const current = toneMap();
    if (!current) return null;
    const fixed = corrections();
    return { guitars: current.guitars, ranges: ranges(toneMapNow(current), fixed), fixed: Object.keys(fixed).length > 0 };
}

/** Guitar's "Shift my sound": the shift worked out for the tab on screen (utils/tabAdapter.js, soundFit). */
function followTuning() {
    // By section, followTab sets it from where playback is
    if (!shiftedSections()) setShift(soundChosen() ? adaptSummary()?.soundShift || 0 : 0);
}

/**
 * Sets the dock to the part chosen for playing along, once for each tab while the rig is on, so that a press by hand
 * stays. A part the tab cannot play yet is left alone until it can.
 */
function followPart() {
    const key = tabKey();
    if (dockSet?.key === key && dockSet.part === settings.part) return;
    const button = $(PART_BUTTONS[settings.part]);
    if (!button || button.disabled || button.classList.contains('is-offer')) return;
    const before = dockSet?.key === key ? dockSet.before : Object.keys(PART_BUTTONS).find((p) => $(PART_BUTTONS[p])?.getAttribute('aria-pressed') === 'true');
    dockSet = { key, part: settings.part, before };
    if (button.getAttribute('aria-pressed') !== 'true') button.click();
}

/** The rig is off: the dock goes back, unless it was changed by hand since. */
function restorePart() {
    const was = dockSet;
    dockSet = null;
    if (!was?.before || was.before === was.part || was.key !== tabKey()) return;
    if ($(PART_BUTTONS[was.part])?.getAttribute('aria-pressed') === 'true') $(PART_BUTTONS[was.before])?.click();
}

/** Keeps the tuning in step with the tab while the rig is on or on screen. */
/** The rig in the reader's Guitar menu: its switch, what is playing, and the way into the rest of it. */
function showInGuitar() {
    $('guitarToggleBtn')?.classList.toggle('has-rig', running);
    const power = $('guitarRigPower');
    if (!power) return;
    power.classList.toggle('btn-theme-primary', running);
    power.classList.toggle('btn-theme-outline', !running);
    power.setAttribute('aria-pressed', String(running));
    power.title = running ? 'Turn NAM Rig off' : 'Turn NAM Rig on';
    const rig = songInForce() ? song.rig : settings.rigs[settings.rig];
    const text = `${rig.name} · ${settings.presets[settings.active]?.name || ''}`;
    if ($('guitarRigNow').textContent !== text) $('guitarRigNow').textContent = text;
}

function buildGuitarSection() {
    const section = $('guitarRig');
    if (!section) return;
    section.setAttribute('role', 'group');
    section.setAttribute('aria-labelledby', 'guitarRigTitle');
    section.innerHTML = `
      <div class="guitar-rig-text"><h3 id="guitarRigTitle">NAM Rig</h3><span id="guitarRigNow"></span></div>
      <button type="button" class="btn btn-sm reader-menu-foot-btn" id="guitarRigEdit" aria-label="Edit NAM Rig">Edit</button>
      <button type="button" class="btn btn-theme-outline rig-power-btn" id="guitarRigPower" aria-pressed="false" aria-label="NAM Rig power" title="Turn NAM Rig on"><i class="bi-power" aria-hidden="true"></i></button>`;
    section.hidden = false;
    $('guitarRigPower').addEventListener('click', async () => {
        if (running) return stop();
        await start();
        // Nothing to play through yet: the rig says what it needs
        if (!running) { $('guitarToggleBtn').click(); openRigModal(); }
    });
    $('guitarToggleBtn').addEventListener('click', sync);
    $('guitarRigEdit').addEventListener('click', () => { $('guitarToggleBtn').click(); openRigModal(); });
    $('adaptMethodSoundLabel')?.style.removeProperty('display');
    // With that choice the tab is not always rewritten, so the switch above it says what both do
    const fitLabel = document.querySelector('label[for="adaptEnableSwitch"]');
    if (fitLabel) fitLabel.textContent = 'Fit to my guitar';
    document.addEventListener('guitar:overrides-changed', sync);
    document.dispatchEvent(new CustomEvent('guitar:rig-changed'));
}

/** Turns a rig that cannot go on off, and says why. */
async function turnOff(why) {
    await stop();
    message = `NAM Rig turned off: ${why}.`;
    showToast(message, 'warning', 8000, 'rig-lost');
    render();
}

/** Opens the audio again: nothing else starts streams the system has stopped. */
async function restart() {
    restarting = true;
    try {
        appLog('warn', 'rig restarting its audio');
        await invoke('rig_stop');
        await apply();
        if (message) await turnOff('its audio stopped');
    } finally {
        restarting = false;
        health.pause();
    }
}

/** A rig whose device has gone is turned off, which gives the app its sound back; one whose audio stopped is restarted. */
async function watchDevice() {
    if (restarting) return;
    const status = await invoke('rig_status').catch(() => null);
    if (!status || !running || restarting) return;
    if (status.busy) return health.pause();
    // Not running: a device that went could not be opened again
    if (!status.running || status.lost) {
        appLog('warn', `rig lost its device: ${(status.events || []).join('; ') || status.session || 'no details'}`);
        return turnOff('its audio device was disconnected');
    }
    // A phone's app that is away has its audio stopped on purpose, and may not take it back yet
    if (document.visibilityState !== 'visible') return health.pause();
    const verdict = health.check(status);
    if (verdict === 'restart') await restart();
    else if (verdict === 'give-up') await turnOff('its audio stopped');
}

function sync() {
    if (running) watchDevice();
    refreshSong();
    const open = $('rigModal') && $('rigModal').style.display !== 'none';
    $('rigToggleBtn')?.classList.toggle('rig-on', running);
    showInGuitar();
    if (running) followPart(); else if (dockSet) restorePart();
    const label = $('rigStatusLabel');
    if (label) label.textContent = running ? `On · ${settings.presets[settings.active]?.name || ''}` : 'Play through amp captures';
    const watch = running || open || soundChosen();
    if (watch && !pollTimer) {
        pollTimer = setInterval(sync, 1000);
    } else if (!watch && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = 0;
    }
    followTuning();
    const follow = (running && settings.auto) || Boolean(shiftedSections());
    if (follow && !followTimer) {
        followed = null;
        followTimer = setInterval(followTab, 30);
    } else if (!follow && followTimer) {
        clearInterval(followTimer);
        followTimer = 0;
        clearScoreMarks('rig');
    }
    // The volume buttons and the cable change this without telling the page
    if (open && quietOutput() !== shownQuiet) render();
    // The list of parts follows the open tab
    if (open && settings.auto && view === 'song') {
        const current = toneMap();
        const shownNow = current ? `${mapKey()}:${current.map.length}` : '';
        if (shownNow !== shownTone) {
            shownTone = shownNow;
            render();
        }
    }
}

// ---- Screen ----------------------------------------------------------------

function render() {
    const body = $('rigModalBody');
    if (!body || $('rigModal').style.display === 'none' || drag) return;
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset.f : null;
    drawnWidth = body.clientWidth;
    const style = getComputedStyle(body);
    const width = Math.max(280, drawnWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    const scroll = body.scrollTop;
    shownQuiet = quietOutput();
    body.innerHTML = rigHtml({
        view, running, message, menu, picking, open: openPedal, settings, devices, calibrating, latency, width,
        coarse: matchMedia('(pointer: coarse)').matches,
        cabKind: cabKind(presetNow().nam), song: songState(), soloName: $('dockSoloBtn')?.textContent.trim() || 'Guitars',
        partsDefault: isDefaultWhileOn(), edited: isEdited(rigNow()),
        parts: view === 'song' && settings.auto ? songParts() : null, naming, deleting, quiet: shownQuiet });
    body.scrollTop = scroll;
    if (focused) body.querySelector(`[data-f="${focused}"]`)?.focus({ preventScroll: true });
    renderPower(width < 520);
}

/** The switch sits in the title row: the dialog's, or the Tools page's (phone and wide have one each). */
function renderPower(narrow) {
    const slots = $('rigModal').classList.contains('tool-embedded')
        ? document.querySelectorAll('.tools-shell .sethead-extra, .tools-shell .tool-stage-extra')
        : [$('rigModalPower')];
    const html = powerHtml({ running, settings, narrow });
    for (const slot of slots) {
        if (!slot) continue;
        const focused = slot.contains(document.activeElement);
        slot.innerHTML = html;
        const button = slot.querySelector('[data-power]');
        button.onclick = () => (running ? stop() : start());
        if (focused) button.focus({ preventScroll: true });
    }
}

/** What the screen says about the open tab's rig. */
function songState() {
    const pick = readPick();
    return {
        open: Boolean(getTabStorageId(window.gpState?.currentFile)),
        canSave: Boolean(songPath()),
        inForce: songInForce() ? song.source : null,
        name: song?.rig?.name,
        offered: song?.source === 'pack' ? song.bundle.rigs[0]?.name : null,
        ask: song?.source === 'pack' && song.bundle.rigs.length > 0 && !pick,
        pick: rigIndex(pick) >= 0 ? pick : pick === 'song' ? 'song' : '',
        mine: settings.rigs[rigIndex(settings.current)]?.name || settings.rigs[settings.rig].name
    };
}

const isDefaultWhileOn = () => settings.part === WHILE_ON.part && settings.backingDb === WHILE_ON.backingDb;

const presetNow = () => settings.presets[settings.active];

function pedalAt(path) {
    const [where, index] = path.split('.');
    return { list: presetNow()[where], index: Number(index), where };
}

async function calibrate() {
    calibrating = true;
    message = '';
    render();
    try {
        const level = await invoke('rig_measure');
        if (level.clipped) message = 'The input clipped. Turn your interface\'s gain down, switch it from instrument to line, or turn your guitar down.';
        else if (level.gain_db === null) message = 'Nothing was heard. Check the input.';
        else {
            settings.calibration = { input_db: level.gain_db };
            changed();
        }
    } catch (error) {
        message = String(error);
    }
    calibrating = false;
    render();
}

/** The latency check: the rig goes silent before the cable is asked for, and stays so until Done. */
async function latencyStep(step) {
    if (step === 'open') {
        await invoke('rig_hold', { on: true });
        latency = { step: 'ready' };
    } else if (step === 'done') {
        latency = null;
        await invoke('rig_hold', { on: false });
    } else if (latency) {
        const mine = latency = { step: 'listening' };
        render();
        try {
            const report = await invoke('rig_latency');
            if (latency === mine) latency = { step: 'ready', report };
        } catch (error) {
            if (latency === mine) latency = { step: 'ready', error: String(error) };
        }
    }
    render();
}

/** Leaving the check any way but Done may leave the cable in, so the rig goes off rather than feed itself. */
function leaveLatency() {
    if (latency) stop().catch(() => {});
}

/** Each audio system keeps its own choice of devices. */
function chooseSystem(system) {
    const { input, output } = settings.device;
    const was = systemOf(settings.device, devices) || 'wasapi';
    const kept = { ...settings.device.kept, [was]: { input, output } };
    const only = devices.inputs.filter((x) => isAsio(x.id));
    const first = system === 'asio' && only.length === 1 ? { input: only[0].id, output: only[0].id } : { input: '', output: '' };
    const last = kept[system || 'wasapi'];
    settings.device = { ...settings.device, ...(last?.input ? last : first), system, kept };
}

/** Closes the open menu, letting it fade out first. */
function closeMenu() {
    if (!menu) return;
    menu = false;
    deleting = false;
    const el = $('rigModalBody')?.querySelector('.rig-menu');
    if (!el || matchMedia('(prefers-reduced-motion: reduce)').matches) return render();
    el.classList.add('is-closing');
    setTimeout(render, 150);
}

function onClick(e) {
    const b = e.target.closest('button');
    if (menu && !e.target.closest('.rig-menu-wrap')) closeMenu();
    if (!b) return;
    const d = b.dataset;
    if (deleting && !('rigDelete' in d)) { deleting = false; render(); }
    // Doing anything else drops the choice of an imported preset
    if (picking && !('take' in d)) { picking = null; render(); }
    // Choosing from a menu closes it; Delete stays to be confirmed
    if (menu && b.closest('.rig-menu') && !('rigDelete' in d)) {
        const from = menu;
        menu = false;
        render();
        $('rigModalBody').querySelector(`[data-f="menu.${from}"]`)?.focus({ preventScroll: true });
    }
    if ('fillVolume' in d) { window.AndroidRig.fillVolume(); render(); }
    else if (d.latency) latencyStep(d.latency).catch(failed('The latency check did not run'))
    else if ('rigKeep' in d) saveEdits();
    else if ('partReset' in d) {
        Object.assign(settings, WHILE_ON);
        save();
        applyBacking();
        sync();
        render();
    }
    else if ('rigRevert' in d) resetEdits();
    else if (d.songRig === 'save') saveToSong().catch(failed('Not saved'));
    else if (d.songRig === 'remove') removeFromSong().catch(failed('Not removed'));
    else if (d.answer) answerSong(d.answer).catch(failed('The song\'s rig could not be used'));
    else if ('rigImport' in d) pickRigFile();
    else if ('rigSamples' in d) addSamples().catch(failed('The sample rigs could not be added'));
    else if ('presetImport' in d) pickRigFile(importPreset);
    else if ('take' in d) usePreset(picking.bundle, picking.sounds[Number(d.take)].tone).catch(failed('Could not import'));
    else if ('takeCancel' in d) render();
    else if ('rigExport' in d) exportRig().catch(failed('Not exported'));
    else if ('presetExport' in d) exportRig(settings.active).catch(failed('Not exported'));
    else if (d.view) { leaveLatency(); view = d.view; menu = false; followed = null; render(); }
    else if (d.select !== undefined) select(Number(d.select));
    else if ('rigNew' in d) { addRig(settings, 'New rig', defaults().presets); rigChanged(true); }
    else if ('rigCopy' in d) { addRig(settings, `${settings.rigs[settings.rig].name} copy`, settings.presets); rigChanged(true); }
    else if ('rigRename' in d) startNaming();
    else if ('rigSave' in d) finishNaming(true);
    else if ('rigCancel' in d) finishNaming(false);
    else if ('rigDelete' in d) {
        if (!deleting) { deleting = true; render(); }
        else { removeRig(settings); rigChanged(false); }
    }
    else if (d.menu) { if (menu === d.menu) closeMenu(); else { menu = d.menu; deleting = false; render(); } }
    else if (d.add) {
        const [where, type] = d.add.split('.');
        presetNow()[where].push(pedal(type));
        openPedal = `${where}.${presetNow()[where].length - 1}`;
        menu = false;
        changed();
        render();
    } else if (d.open) { openPedal = openPedal === d.open ? null : d.open; render(); }
    else if (d.stomp) {
        const { list, index } = pedalAt(d.stomp);
        list[index].on = !list[index].on;
        changed();
        render();
    } else if (d.part) {
        const [from, to, slot] = d.part.split('.').map(Number);
        const next = corrections();
        for (let bar = from; bar <= to; bar++) next[bar] = slot;
        correct(next);
        render();
    } else if ('resetMap' in d) { if (song) song.changes = null; correct({}); render(); }
    else if ('pick' in d || 'pickCab' in d) {
        const p = presetNow();
        const cab = 'pickCab' in d;
        pickCapture(cab).then((name) => {
            if (!name) return;
            p[cab ? 'cab' : 'nam'] = name;
            changed();
            render();
        }).catch((error) => { message = String(error); render(); });
    } else if ('noAmp' in d) { presetNow().nam = ''; changed(); render(); }
    else if ('noCab' in d) { delete presetNow().cab; changed(); render(); }
    else if (d.reset) {
        // The knobs only: a pedal switched off stays off
        const { list, index } = pedalAt(d.reset);
        list[index] = { ...pedal(list[index].type), on: list[index].on };
        changed();
        render();
    } else if (d.remove) {
        const { list, index } = pedalAt(d.remove);
        list.splice(index, 1);
        openPedal = null;
        changed();
        render();
    } else if (d.move) {
        const [where, index, by] = d.move.split('.');
        const list = presetNow()[where];
        const to = Number(index) + Number(by);
        [list[Number(index)], list[to]] = [list[to], list[Number(index)]];
        if (openPedal === `${where}.${index}`) openPedal = `${where}.${to}`;
        changed();
        render();
    } else if (d.gainStep) {
        settings.calibration = { input_db: clampGain(settings.calibration.input_db + Number(d.gainStep)) };
        changed();
        render();
    } else if ('calibrate' in d) calibrate();
}

/** The knob's definition and the preset or pedal it belongs to. */
function knobTarget(el) {
    const { knob: path, key } = el.dataset;
    let target = presetNow();
    if (path !== 'preset') {
        const { list, index } = pedalAt(path);
        target = list[index];
    }
    return { target, key, k: (path === 'preset' ? PRESET_KNOBS : PEDALS[target.type].knobs).find((x) => x.key === key) };
}

/** A knob was turned: its dial and readout are updated in place. */
function onInput(e) {
    const el = e.target;
    if ('rigName' in el.dataset) { naming = el.value; return; }
    if (el.dataset.level) {
        const db = Number(el.value);
        settings.backingDb = db;
        const reset = document.querySelector('#rigModalBody [data-part-reset]');
        if (reset) reset.disabled = isDefaultWhileOn();
        el.nextElementSibling.textContent = volumeText(db);
        save();
        applyBacking();
        return;
    }
    if (!el.dataset.knob) return;
    const { target, key, k } = knobTarget(el);
    target[key] = Number(el.value);
    const text = shown(k, target[key]);
    el.setAttribute('aria-valuetext', text);
    el.parentElement.querySelector('.rig-dial').style.setProperty('--turn', turn(k, target[key]));
    el.parentElement.querySelector('output').textContent = text;
    changed();
}

function setKnob(el, value) {
    el.value = value; // the range input clamps and snaps to its step
    onInput({ target: el });
}

// Knobs turn with an up and down drag; the range input underneath keeps the keyboard and screen readers
function onPointerDown(e) {
    const el = e.target.closest('input[data-knob]');
    if (!el || e.button) return;
    e.preventDefault();
    el.focus({ preventScroll: true });
    el.setPointerCapture(e.pointerId);
    drag = { el, y: e.clientY, value: Number(el.value) };
}

function onPointerMove(e) {
    if (!drag) return;
    const range = Number(drag.el.max) - Number(drag.el.min);
    setKnob(drag.el, drag.value + (drag.y - e.clientY) / 160 * range);
}

function onPointerEnd() {
    if (!drag) return;
    drag = null;
    render(); // whatever changed while the knob was held
}

function onDoubleClick(e) {
    const el = e.target.closest('input[data-knob]');
    if (el) setKnob(el, knobTarget(el).k.value);
}

const clampGain = (db) => Math.max(-36, Math.min(36, db));

// ---- Rigs -------------------------------------------------------------------

function startNaming() {
    naming = settings.rigs[settings.rig].name;
    render();
    const input = $('rigModalBody').querySelector('[data-rig-name]');
    input?.focus({ preventScroll: true });
    input?.select();
}

function finishNaming(keep) {
    if (keep) { renameRig(settings, naming); save(); chooseForTab(); }
    naming = null;
    render();
    $('rigModalBody').querySelector('[data-f="rig"]')?.focus({ preventScroll: true });
}

/** Another rig is chosen: the running one takes its presets. */
function rigChanged(nameIt) {
    remember();
    chooseForTab();
    naming = null;
    deleting = false;
    openPedal = null;
    menu = false;
    followed = null;
    changed();
    render();
    if (nameIt) startNaming();
}

function onChange(e) {
    const el = e.target;
    const d = el.dataset;
    if (d.knob || 'rigName' in d) return;
    if ('rig' in d) { chooseRig(settings, Number(el.value)); rigChanged(false); return; }
    if ('songPick' in d) {
        writePick(el.value);
        refreshSong(true).then(changed);
        return;
    }
    if ('auto' in d) settings.auto = el.checked;
    else if ('background' in d) settings.background = el.value;
    else if ('system' in d) {
        chooseSystem(el.value);
        // No device yet on that system: nothing to move the rig to
        if (running && !settings.device.input) {
            save();
            stop().catch(() => {});
            return;
        }
    }
    else if (d.device === 'asio') settings.device = { ...settings.device, input: el.value, output: el.value };
    else if ('partOn' in d) settings.part = el.value;
    else if (d.device) settings.device = { ...settings.device, [d.device]: d.device === 'buffer' ? Number(el.value) : el.value };
    else if ('gain' in d) settings.calibration = { input_db: clampGain(Number(el.value) || 0) };
    else return;
    changed();
    render();
    sync();
}

export async function openRigModal() {
    const modal = $('rigModal');
    if (!modal) return;
    modal.style.display = 'flex';
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('modal-open');
    view = 'presets';
    naming = null;
    deleting = false;
    menu = false;
    openPedal = null;
    render();
    sync();
    firstSamples();
    queueLibrary();
    try {
        await loadDevices();
    } catch (error) {
        message = String(error);
    }
    render();
}

export function closeRigModal() {
    const modal = $('rigModal');
    if (!modal || modal.style.display === 'none') return;
    menu = false;
    picking = null;
    leaveLatency();
    modal.style.display = 'none';
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('modal-open');
    sync();
}

/** The commands exist only where the rig does: the native app on Linux, Windows, macOS, iOS and Android, but not on a TV. */
export async function rigAvailable() {
    if (!window.__TAURI__?.core || window.AndroidRig?.isAvailable() === false) return false;
    try {
        running = (await invoke('rig_status')).running;
        return true;
    } catch {
        return false;
    }
}

export async function initRig() {
    if (!await rigAvailable()) return;
    const row = $('rigPill');
    if (!row) return;
    row.style.display = '';
    for (const id of ['rigControlsRow', 'rigPresetControlsRow']) $(id)?.style.removeProperty('display');
    buildGuitarSection();
    queueLibrary();
    // iOS stops the app's audio once it is left, and Android silences the input
    if (isIOSDevice() || window.AndroidRig) document.addEventListener('visibilitychange', () => { if (document.hidden && running) stop().catch(() => {}); });
    // A build with ASIO is a GPL one, and the About page says so
    invoke('rig_asio').then((asio) => { if (asio) document.querySelectorAll('[data-asio]').forEach((el) => { el.hidden = false; }); }).catch(() => {});
    // Another device's changes arrive with the library's own reads
    window.addEventListener('folderLibrary:reading', (e) => { if (e.detail?.phase === 'done') queueLibrary(); });
    $('rigToggleBtn').addEventListener('click', openRigModal);
    // The tab's library song may be named a moment after its file
    window.addEventListener('majestictab:file-loaded', () => { sync(); setTimeout(sync, 800); });
    $('rigModalCloseBtn').addEventListener('click', closeRigModal);
    const modal = $('rigModal');
    modal.addEventListener('click', (e) => { if (e.target === modal && !modal.classList.contains('tool-embedded')) closeRigModal(); });
    const body = $('rigModalBody');
    body.addEventListener('click', onClick);
    body.addEventListener('input', onInput);
    body.addEventListener('change', onChange);
    body.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && 'rigName' in e.target.dataset) { e.preventDefault(); finishNaming(true); }
    });
    body.addEventListener('pointerdown', onPointerDown);
    body.addEventListener('pointermove', onPointerMove);
    body.addEventListener('pointerup', onPointerEnd);
    body.addEventListener('pointercancel', onPointerEnd);
    body.addEventListener('dblclick', onDoubleClick);
    // The layout follows the room the rig has: the dialog, or the Tools page
    new ResizeObserver(() => { if (body.clientWidth && body.clientWidth !== drawnWidth) render(); }).observe(body);
    // Escape closes an open menu alone: caught before the app's Back closes the whole dialog
    window.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !(menu || naming !== null || deleting) || modal.style.display === 'none') return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (naming !== null) finishNaming(false);
        else if (deleting) { deleting = false; render(); }
        else {
            const from = menu;
            closeMenu();
            body.querySelector(`[data-f="menu.${from}"]`)?.focus({ preventScroll: true });
        }
    }, true);
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal.style.display !== 'none' && !modal.classList.contains('tool-embedded')) closeRigModal();
        // Switching while playing, with the tab on screen
        const n = /^Digit([1-3])$/.exec(e.code)?.[1];
        if (running && n && e.altKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            select(Number(n) - 1);
            sync();
        }
    });
    sync();
}
