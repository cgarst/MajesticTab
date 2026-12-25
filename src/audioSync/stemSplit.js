// stemSplit.js
// Splits a recording on this device into stems with the app's native separator (build/tauri/src-tauri/src/stem_split.rs)
// and saves them as the song's "All stems" recording, the same set a pack of stems makes (stemSet.js). The webview's own
// decoder reads the audio, so the stems are on the timeline the player uses, and its encoder writes them as AAC
// (aacFile.js). The set names the mix it came from
// (`splitFrom`) and that the parts add up to it (`stemsComplete`), so the stems play with the mix's map points and an
// export says where they came from. Nothing about the split is written into a pack beyond that.
// The native calls and the stores are passed in for tests (tests/audioSync/stemSplit.test.mjs).

import { saveAudioFile, getAudioFile, unlinkAudioFile } from './audioFileStore.js';
import { setRecordingMeta, listRecordingMeta } from './recordingMeta.js';
import { decodeAudio } from './audioDecode.js';
import { aacSupported, encodeM4a } from './aacFile.js';
import { mediaKey } from './syncStore.js';
import { isPathKey, pathAddStems } from '../folderLibraryPlayer.js';
import { makeProvenance } from '../provenance.js';

/** The separator, as the stems say it made them (MusicPackSpec 6.5): software made them, not a person. */
export const SPLIT_TOOL = 'Demucs htdemucs_6s';
const RATE = 44100;
const CHUNK_FRAMES = 1 << 18;
const MODEL_PIECE = 1 << 21;
const PROGRESS_EVENT = 'stem-split-progress';
/** A part quieter than this is not in the song (the model gives a faint trace of what it did not hear). */
const SILENT_DB = -60;
const DEVICE_KEY = 'majestictab_split_cpu';
const UNFINISHED_KEY = 'majestictab_split_unfinished';

// The separator's names, in the order the parts are listed; the first one that is there leads the set
export const PARTS = [
    { source: 'guitar', label: 'Guitar', instrument: 'guitar' },
    { source: 'bass', label: 'Bass', instrument: 'bass' },
    { source: 'drums', label: 'Drums', instrument: 'drums' },
    { source: 'piano', label: 'Keys', instrument: 'keys' },
    { source: 'vocals', label: 'Vocals', instrument: 'vocals' },
    { source: 'other', label: 'Other', instrument: 'other' },
];

const tauri = () => globalThis.window?.__TAURI__;

let status = null;

/** What the native side says (`{ modelInstalled, modelBytes, customModel, bundled, running, lowMemory, totalMemory, graphics, background }`), or null where this build cannot split. */
export async function splitStatus({ fresh = false } = {}) {
    if (!tauri()?.core || !(await aacSupported())) return null;
    if (!status) note({ invoke: (c, a) => tauri().core.invoke(c, a) }, 'the page loaded');
    if (fresh || !status) status = tauri().core.invoke('stem_split_status').catch(() => null);
    return status;
}

const RECOMMENDED_GB = 8;

/** The warning shown with a split on a device with less memory than recommended, or with little free, else ''. The split is offered all the same. */
export function lowMemoryWarning(info, { remote = false } = {}) {
    if (!info) return '';
    // The system counts a little under what a device is sold with (3.8 for 4 GB), so round up
    const gb = info.totalMemory ? Math.ceil(info.totalMemory / 2 ** 30) : 0;
    const small = gb > 0 && gb < RECOMMENDED_GB;
    if (!small && !info.lowMemory) return '';
    // An iPhone or iPad splits inside the app; elsewhere the split has a process of its own
    const outcome = info.graphics === 'phone' ? 'MajesticTab may close during the split' : 'the split may fail';
    if (small) return `${remote ? 'The computer' : 'This device'} has ${gb} GB of memory (${RECOMMENDED_GB} GB recommended), so ${outcome}.`;
    return `Memory is low, so ${outcome}. Closing other apps can help.`;
}

/** This device only: keep off the graphics card. */
export const useCpuOnly = () => { try { return localStorage.getItem(DEVICE_KEY) === '1'; } catch { return false; } };
export const setCpuOnly = (on) => { try { if (on) localStorage.setItem(DEVICE_KEY, '1'); else localStorage.removeItem(DEVICE_KEY); } catch { /* optional */ } };

export const removeModel = () => tauri().core.invoke('stem_split_remove_model');

/** Back to the app's own model, leaving what a person supplied behind. */
export const useDefaultModel = () => tauri().core.invoke('stem_split_default_model');

/** Sends a model file the person chose to the native side, which checks it and keeps it, or says why not. */
export async function importModel(file, invoke = (command, args) => tauri().core.invoke(command, args)) {
    await invoke('stem_split_model_begin');
    for (let at = 0; at < file.size; at += MODEL_PIECE) {
        const bytes = new Uint8Array(await file.slice(at, at + MODEL_PIECE).arrayBuffer());
        await invoke('stem_split_model_append', audioMessage(bytes));
    }
    await invoke('stem_split_model_finish', { name: file.name });
}

/** This device only: the split of this recording started and never ended, as when the system closed the app. */
export const splitUnfinished = (audioId) => { try { return localStorage.getItem(UNFINISHED_KEY) === String(audioId); } catch { return false; } };
const markUnfinished = (audioId) => { try { if (audioId) localStorage.setItem(UNFINISHED_KEY, String(audioId)); else localStorage.removeItem(UNFINISHED_KEY); } catch { /* optional */ } };

/** Was this recording split already: another recording of the song names it as the mix its stems came from. */
export function alreadySplit(songKey, audioId, storage) {
    const key = mediaKey({ kind: 'local', audioId });
    return Object.values(listRecordingMeta(songKey, storage)).some((m) => m.splitFrom === key);
}

/** Can this recording be split: a single file (not a part or a set of stems) that has not been split yet. */
export function splittable(songKey, audioId, storage) {
    if (!songKey || !audioId) return false;
    const meta = listRecordingMeta(songKey, storage)[mediaKey({ kind: 'local', audioId })];
    if (meta?.stems || meta?.stemOf || meta?.role === 'stem') return false;
    return !alreadySplit(songKey, audioId, storage);
}

/** Interleaves frames `from` up to `from + count` of two channels into a new array. */
export function interleave(left, right, from, count) {
    const out = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
        out[2 * i] = left[from + i];
        out[2 * i + 1] = right[from + i];
    }
    return out;
}

/** `audio` at `rate`, resampled when it is at another one. The separator and the encoder take RATE only. */
export async function atRate(audio, rate = RATE, Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext) {
    if (audio.sampleRate === rate) return audio;
    const out = new Offline(2, Math.round(audio.length * rate / audio.sampleRate), rate);
    const source = out.createBufferSource();
    source.buffer = audio;
    source.connect(out.destination);
    source.start();
    return out.startRendering();
}

async function decodeStereo(data) {
    // The decode is asked for at RATE, but can come back at another rate (aacPriming.js)
    const audio = await atRate(await decodeAudio(data));
    return { frames: audio.length, left: audio.getChannelData(0), right: audio.getChannelData(Math.min(1, audio.numberOfChannels - 1)) };
}

/** The audio as the app takes it: bytes, except on Android, whose webview can only send text. */
export function audioMessage(bytes, android = /Android/.test(globalThis.navigator?.userAgent || '')) {
    if (!android) return bytes;
    let text = '';
    for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    return { base64: btoa(text) };
}

const environment = () => ({
    invoke: (command, args) => tauri().core.invoke(command, args),
    listen: (event, handler) => tauri().event.listen(event, handler),
    decode: decodeStereo,
    encode: encodeM4a,
    getFile: getAudioFile,
    save: saveAudioFile,
    addToFolder: pathAddStems,
    unlink: unlinkAudioFile,
    setMeta: setRecordingMeta,
});

/**
 * Turns the steps of a split into `onProgress(phase, percent, overall)`, `overall` being how far the whole of it is.
 * Loading the model and the first stretch of the song give no count, so that wait is "Getting ready" until the separator
 * has finished something, and the model's download has a share only when there is one.
 */
export function progressReporter(onProgress) {
    let from = 5;   // where separating starts: after reading, or after the download
    return (phase, percent) => {
        if (phase === 'model') from = 15;
        if (phase === 'split' && !percent) return;
        const p = Math.max(0, Math.min(100, Number(percent) || 0));
        const overall = {
            read: p * 0.05, model: 5 + p * 0.10, prepare: from,
            split: from + p * (85 - from) / 100, encode: 85 + p * 0.13, save: 98,
        }[phase] ?? p;
        onProgress?.(phase, percent, Math.round(overall));
    };
}

const aborted = () => new DOMException('Cancelled', 'AbortError');

/** A note for the native log (iOS writes it to a file a computer can read; elsewhere it is dropped). Never throws. */
const note = (env, text) => { try { Promise.resolve(env.invoke('stem_split_note', { note: text })).catch(() => {}); } catch { /* optional */ } };

/** The parts a split's set is made of: those the song has, or all of them when it would be left with fewer than two. */
export function presentParts(stems) {
    const present = PARTS.filter((p) => stems.some((s) => s.name === p.source && s.levelDb > SILENT_DB));
    return present.length >= 2 ? present : PARTS.filter((p) => stems.some((s) => s.name === p.source));
}

/**
 * The saving half of a split, for the separator in this app and for the server's (bulkStems/serverSplit.js): puts the parts
 * of the recording `file` into the library. This is the only writer of a split's set.
 * @param {object} split
 * @param {{ name: string, levelDb: number }[]} split.stems what the separator gave
 * @param {number} split.frames sample frames in each
 * @param {(part: object, progress: (done: number) => void) => Promise<Uint8Array>} split.encodedPart a part as an .m4a file
 * @param {{ meta: object, part: object }[]} [split.saved] filled with what is stored one file at a time, for the caller to
 *   remove when a later step fails
 */
export async function saveStems(songKey, file, { stems, frames, device, encodedPart, saved = [], check = () => {}, onProgress = () => {} }, env = environment()) {
    const parts = presentParts(stems);
    const inFolder = isPathKey(songKey);   // folder library: the set is written as one stem group once every part is there
    const pending = [];
    const base = String(file.name || 'Song').replace(/\.[a-z0-9]{1,5}$/i, '');
    for (const [i, part] of parts.entries()) {
        check();
        const say = (done) => onProgress('encode', Math.round(100 * (i + done) / parts.length));
        say(0);
        const encoded = await encodedPart(part, say);
        const buffer = encoded.slice().buffer;
        const track = { name: `${base} - ${part.label}.m4a`, type: 'audio/mp4', data: buffer, durationMs: Math.round(frames * 1000 / RATE), provenance: makeProvenance({ method: 'generated', tool: SPLIT_TOOL }) };
        if (inFolder) pending.push({ ...track, label: part.label, instrument: part.instrument });
        else saved.push({ meta: await env.save({ ...track, songKey }), part });
    }
    check();
    onProgress('save', 0);   // the files are put into the library: there is no count for that, the sheet says what is happening
    note(env, 'all parts encoded, saving');
    const left = PARTS.filter((p) => !parts.includes(p)).map((p) => p.label);
    if (inFolder) {
        const added = await env.addToFolder(songKey, { stems: pending, mixAudioId: file.id });
        if (!added) throw new Error('The stems were not added');
        return { lead: added.lead, count: pending.length, left, device };
    }
    const lead = saved[0];
    const leadKey = mediaKey({ kind: 'local', audioId: lead.meta.id });
    env.setMeta(songKey, { kind: 'local', audioId: lead.meta.id }, {
        role: 'original', label: 'All stems',
        // Audio in the Guitar Pro file is not a recording a set can name
        ...(file.embedded ? {} : { splitFrom: mediaKey({ kind: 'local', audioId: file.id }), stemsComplete: true }),
        stems: saved.map(({ meta, part }) => ({ audioId: meta.id, label: part.label, instrument: part.instrument })),
    });
    for (const { meta, part } of saved.slice(1)) {
        env.setMeta(songKey, { kind: 'local', audioId: meta.id }, { role: 'stem', stemOf: leadKey, label: part.label, instrument: part.instrument });
    }
    return { lead: lead.meta, count: saved.length, left, device };
}

/**
 * Splits the recording `file` (its stored metadata, `{ id, name, durationMs }`) of a song and saves the stems.
 * @param {object} [options]
 * @param {boolean} [options.cpu]
 * @param {(phase: 'read'|'model'|'prepare'|'split'|'encode'|'save', percent: number, overall: number) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ lead: object, count: number, left: string[], device: string }>} `lead` is the saved metadata of
 *   the set's lead file, `left` the labels of parts the song does not have
 * @throws nothing is kept then. An `AbortError` when cancelled, else an Error whose message says why.
 */
export async function splitRecording(songKey, file, options = {}, env = environment()) {
    // The native side has one work folder: a second split (the reader's, or Bulk instrument separation) would clear the first's.
    // One that was just cancelled is waited for.
    while (current) {
        if (!current.signal?.aborted) throw new Error('Another song is being split');
        await current.done;
    }
    let release;
    current = { signal: options.signal, done: new Promise((resolve) => { release = resolve; }) };
    try {
        return await splitNow(songKey, file, options, env);
    } finally {
        current = null;
        release();
    }
}

let current = null;   // { signal, done } while a split is going

async function splitNow(songKey, file, { cpu = false, onProgress: listener, signal }, env) {
    const onProgress = progressReporter(listener);
    const check = () => { if (signal?.aborted) throw aborted(); };
    const cancel = () => { env.invoke('stem_split_cancel').catch(() => {}); };
    const saved = [];
    let stopListening = null;
    let begun = false;
    try {
        check();
        onProgress('read', 0);
        // The audio in a Guitar Pro file brings its own bytes: it is not in the audio store
        const stored = file.data ? file : await env.getFile(file.id);
        if (!stored?.data) throw new Error('This audio file is not on this device');
        const data = stored.data.arrayBuffer ? await stored.data.arrayBuffer() : stored.data;
        let audio;
        try { audio = await env.decode(data); } catch { throw new Error('This audio file could not be read'); }
        check();
        await env.invoke('stem_split_begin', { frames: audio.frames });
        begun = true;
        note(env, `begin, ${audio.frames} frames`);
        markUnfinished(file.id);
        signal?.addEventListener('abort', cancel);
        for (let from = 0; from < audio.frames; from += CHUNK_FRAMES) {
            check();
            const chunk = interleave(audio.left, audio.right, from, Math.min(CHUNK_FRAMES, audio.frames - from));
            await env.invoke('stem_split_append', audioMessage(new Uint8Array(chunk.buffer)));
            onProgress('read', Math.round(100 * Math.min(1, (from + CHUNK_FRAMES) / audio.frames)));
        }
        audio = null;
        stopListening = await env.listen(PROGRESS_EVENT, ({ payload }) => { if (!signal?.aborted) onProgress(payload.phase, payload.percent); });
        check();
        note(env, 'the model is running');
        const outcome = await env.invoke('stem_split_run', { cpu, name: String(file.name || '') });
        note(env, `the model is done, ${outcome.frames} frames, ${outcome.stems.length} stems`);
        check();

        return await saveStems(songKey, file, {
            stems: outcome.stems, frames: outcome.frames, device: outcome.device, saved, check, onProgress,
            encodedPart: async (part, say) => {
                note(env, `encoding ${part.label}`);
                const encoded = await env.encode(async (from, count) => {
                    const bytes = await env.invoke('stem_split_read', { name: part.source, from, count });
                    const buffer = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).slice().buffer;
                    const samples = new Float32Array(buffer);
                    if (outcome.gain !== 1) for (let s = 0; s < samples.length; s++) samples[s] *= outcome.gain;
                    return samples;
                }, outcome.frames, { signal, onProgress: say });
                note(env, `encoded ${part.label}, ${encoded.length} bytes`);
                return encoded;
            },
        }, env);
    } catch (e) {
        note(env, `failed: ${e?.name || ''} ${e?.message || e}`);
        // Nothing half-made is kept
        for (const { meta } of saved) { try { await env.unlink(meta.id, songKey); } catch { /* best effort */ } }
        if (signal?.aborted || e === 'cancelled' || e?.message === 'cancelled') throw aborted();
        throw e instanceof Error || e?.name === 'AbortError' ? e : new Error(String(e));
    } finally {
        signal?.removeEventListener('abort', cancel);
        stopListening?.();
        markUnfinished(null);
        if (begun) await env.invoke('stem_split_end').catch(() => {});
    }
}
