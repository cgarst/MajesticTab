// rigFile.js
// Rigs in the form MusicPackSpec section 15 gives them: in a pack's manifest, in a `.mrig` rig file, and in the
// `rig.mrig` a library song keeps in its folder. A "bundle" is { rigs, captures: Map(path -> bytes), tones }, where
// `rigs` are in the spec's form and `tones` are [{ scoreSha256, changes }]. Pure: no DOM, no device.

import { openPackIndex, readDirectory, readEntry, zipParts, concatParts, bytesSource, checkEntryName, packReady } from '../mpak/pack.js';
import { sha256 } from '../utils/sha256.js';
import { PEDALS, PRESET_KNOBS } from './pedals.js';
import { SLOTS } from './toneMap.js';

export const SONG_RIG_FILE = 'rig.mrig';
export const ROLES = SLOTS.map((s) => s.toLowerCase());
const MAX_JSON = 1 << 20;
const MAX_CAPTURE = 32 << 20;
const MAX_CAB = 1 << 20;
// Kept in rig.json beside the rigs: a song's tone changes, which a pack puts on its scores instead
const TONES = 'x-majestictab-tones';

const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const number = (value, fallback, min = -Infinity, max = Infinity) => (Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback);
const text = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 60) : fallback);

function toEffect(pedal) {
    const params = Object.fromEntries(PEDALS[pedal.type].knobs.filter((k) => Number.isFinite(pedal[k.key])).map((k) => [camel(k.key), pedal[k.key]]));
    return { type: camel(pedal.type), ...(pedal.on === false ? { on: false } : {}), ...(Object.keys(params).length ? { params } : {}) };
}

/** The app's pedal for a spec effect, or null for one it does not have there. */
function fromEffect(effect, where) {
    const type = Object.keys(PEDALS).find((t) => camel(t) === effect?.type);
    if (!type || (where === 'pre' && PEDALS[type].after)) return null;
    const pedal = { type, on: effect.on !== false };
    for (const k of PEDALS[type].knobs) pedal[k.key] = number(effect.params?.[camel(k.key)], k.value, k.min, k.max);
    return pedal;
}

const knobDefault = (key) => PRESET_KNOBS.find((k) => k.key === key);
const knob = (value, key) => number(value, knobDefault(key).value, knobDefault(key).min, knobDefault(key).max);

/** A spec tone as one of the app's presets. Effects the app does not have are named in `skipped`. */
export function fromTone(tone, fallbackName, captureName, skipped = []) {
    const chain = (where) => (Array.isArray(tone[where]) ? tone[where] : []).flatMap((e) => {
        const pedal = fromEffect(e, where);
        if (!pedal) skipped.push(String(e?.type));
        return pedal ? [pedal] : [];
    });
    let nam = '';
    if (tone.amp) {
        if (tone.amp.format === 'nam') nam = captureName(tone.amp.path) || '';
        else skipped.push(`${tone.amp.format} capture`);
    }
    let cab = '';
    if (tone.cab) {
        if (tone.cab.format === 'wav') cab = captureName(tone.cab.path) || '';
        else skipped.push(`${tone.cab.format} cabinet`);
    }
    return {
        name: text(tone.name, fallbackName), nam, ...(cab ? { cab } : {}),
        gate_db: knob(tone.gateDb, 'gate_db'), input_db: knob(tone.driveDb, 'input_db'), level_db: knob(tone.levelDb, 'level_db'),
        pre: chain('pre'), post: chain('post'),
    };
}

/**
 * A spec rig as one of the app's: clean, rhythm and lead. A role the rig lacks takes its preset from `blank`.
 * @param captureName archive path -> the name the capture has on this device
 */
export function fromSpecRig(spec, captureName, blank, skipped = []) {
    const presets = ROLES.map((role, i) => {
        const tone = spec.tones?.find((t) => t?.role === role);
        return tone ? fromTone(tone, SLOTS[i], captureName, skipped) : JSON.parse(JSON.stringify(blank[i]));
    });
    return { name: text(spec.name, 'Rig'), presets };
}

/**
 * The bundle of one rig. `slots` picks which presets go (all three, or one to share a single sound).
 * @param readCapture name -> Promise of the capture's bytes
 */
export async function bundleOfRig(rig, readCapture, { slots = [0, 1, 2], tones = [] } = {}) {
    const captures = new Map(), paths = new Map();
    const out = [];
    for (const i of slots) {
        const p = rig.presets[i];
        const tone = { role: ROLES[i], name: p.name };
        for (const [field, name, format] of [['amp', p.nam, 'nam'], ['cab', p.cab, 'wav']]) {
            if (!name) continue;
            if (!paths.has(name)) {
                const bytes = await readCapture(name);
                const path = `rig/${name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')}`;
                paths.set(name, { format, path, sha256: await sha256(bytes), size: bytes.length });
                captures.set(path, bytes);
            }
            tone[field] = paths.get(name);
        }
        Object.assign(tone, { gateDb: p.gate_db, driveDb: p.input_db, levelDb: p.level_db });
        for (const where of ['pre', 'post']) if (p[where].length) tone[where] = p[where].map(toEffect);
        out.push(tone);
    }
    return { rigs: [{ id: rig.id || 'rig', name: rig.name, tones: out }], captures, tones };
}

/** The bytes of a `.mrig` file (or of a song's `rig.mrig`, which may hold tone changes and no rig). */
export async function writeRigFile({ rigs, captures, tones = [] }) {
    const doc = { format: 'mrig', version: 1, generator: { name: 'MajesticTab' }, rigs, ...(tones.length ? { [TONES]: tones } : {}) };
    const files = [{ name: 'rig.json', data: new TextEncoder().encode(JSON.stringify(doc, null, 2) + '\n') }];
    for (const [name, data] of captures) files.push({ name, data });
    const { parts } = await zipParts(files);
    return concatParts(parts);
}

const usable = (path) => {
    if (typeof path !== 'string' || !path.startsWith('rig/')) return false;
    try { checkEntryName(path); return true; } catch { return false; }
};
const rigsOf = (list) => (Array.isArray(list) ? list.filter((r) => r && Array.isArray(r.tones) && r.tones.length) : []);
/** The captures the rigs name, read with `read`. One that is not the file its tone was made with is left out. */
async function capturesOf(rigs, has, read) {
    await packReady();   // checkEntryName
    const captures = new Map();
    const named = rigs.flatMap((r) => r.tones.flatMap((t) => [[t?.amp, MAX_CAPTURE], [t?.cab, MAX_CAB]]));
    for (const [file, maxSize] of named) {
        if (!file || !usable(file.path) || captures.has(file.path) || !has(file.path)) continue;
        const bytes = await read(file.path, maxSize);
        if (!file.sha256 || await sha256(bytes) === file.sha256) captures.set(file.path, bytes);
    }
    return captures;
}

export async function readRigFile(bytes) {
    const source = bytesSource(bytes);
    const entries = new Map((await readDirectory(source)).map((e) => [e.name, e]));
    const json = entries.get('rig.json');
    if (!json) throw new Error('not a rig file');
    const doc = JSON.parse(new TextDecoder().decode(await readEntry(source, json, { maxSize: MAX_JSON })));
    if (doc.format !== 'mrig') throw new Error('not a rig file');
    if (doc.version !== 1) throw new Error('this rig file needs a newer version of the app');
    const rigs = rigsOf(doc.rigs);
    const captures = await capturesOf(rigs, (p) => entries.has(p), (p, maxSize) => readEntry(source, entries.get(p), { maxSize }));
    return { rigs, captures, tones: Array.isArray(doc[TONES]) ? doc[TONES] : [] };
}

/** The rigs and tone changes a pack carries, or null when it has neither. */
export async function bundleOfPack(opened) {
    const rigs = rigsOf(opened.manifest.rigs);
    const tones = (opened.manifest.scores || []).filter((s) => Array.isArray(s.toneChanges)).map((s) => ({ scoreSha256: s.sha256, changes: s.toneChanges }));
    if (!rigs.length && !tones.length) return null;
    const captures = await capturesOf(rigs, (p) => opened.entries.includes(p), (p, maxSize) => opened.file(p, maxSize));
    return { rigs, captures, tones };
}

/**
 * What a library song has: its own `rig.mrig` when there is one (`saved`), else what a pack in its folder carries
 * (`pack`). Null when it has neither.
 * @param view a song view from the folder library
 */
export async function readSongRig(store, view) {
    const own = `${view.path}/${SONG_RIG_FILE}`;
    if (await store.stat(own)) return { ...await readRigFile(await store.read(own)), source: 'saved' };
    const packs = (await store.list(`${view.path}/`)).filter((e) => e.path.toLowerCase().endsWith('.mpak'));
    for (const e of packs) {
        // Read in pieces: the pack may hold hours of audio
        const source = e.size === undefined ? bytesSource(await store.read(e.path))
            : { size: e.size, read: (start, end) => store.read(e.path, { range: { start, end } }) };
        const bundle = await bundleOfPack(await openPackIndex(source));
        if (bundle) return { ...bundle, source: 'pack' };
    }
    return null;
}

/** Puts a bundle into a pack being built: `manifest.rigs`, the captures, and tone changes on the scores they belong to. */
export function addToPack(manifest, files, { rigs, captures, tones }) {
    if (rigs.length) {
        manifest.rigs = rigs;
        for (const [path, bytes] of captures) files.set(path, bytes);
    }
    for (const score of manifest.scores) {
        const own = tones.find((t) => t.scoreSha256 === score.sha256);
        if (own?.changes?.length) score.toneChanges = own.changes;
    }
}

/** Tone changes for a tone map (one slot per bar): an entry at each bar where the role changes. */
export const toneChangesOf = (slots) => slots.flatMap((slot, bar) => (bar && slots[bar - 1] === slot ? [] : [{ bar, role: ROLES[slot] }]));

/** The map with a score's tone changes over it. Bars before the first change, and unknown roles, keep what they had. */
export function withToneChanges(map, changes) {
    let slot = null;
    const at = new Map((changes || []).map((c) => [c.bar, ROLES.indexOf(c.role)]));
    return map.map((bar, i) => {
        if (at.has(i) && at.get(i) >= 0) slot = at.get(i);
        return slot === null ? bar : { ...bar, slot, why: 'saved with the song' };
    });
}
