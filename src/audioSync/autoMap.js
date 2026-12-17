// autoMap.js
// "Map automatically": gathers the open score and a local recording, runs the aligner in a worker and saves what it
// finds as ordinary sync points. The recording is decoded here with the webview's own decoder, so the points are on
// the same timeline the player uses.

import { getMidiTickLookup } from '../gpProcessor/gpPlayer.js';
import { buildScoreTimeline, playedBarsFromLookup } from './scorePositions.js';
import { scoreNotes } from './scoreEvents.js';
import { SAMPLE_RATE } from './alignFeatures.js';
import { getAudioFile } from './audioFileStore.js';
import { getRecordingMeta } from './recordingMeta.js';
import { stemsOfMeta } from './stemSet.js';
import { loadRecord, saveRecord, SYNC_CHANGED_EVENT, AUTO_MAP_VERSION, isAutoMapOutdated } from './syncStore.js';
import { saveDoubts, saveUnchecked, uncheckedMap } from './mapDoubts.js';

export { AUTO_MAP_VERSION, isAutoMapOutdated };

const FAILURES = {
    'no-fit': 'This recording does not fit the score well enough to map. It may be a different version or arrangement.',
    'no-path': 'The points you placed do not fit this recording. Check them, then map again.',
    anchors: 'Some points are out of order. Fix the flagged points, then map again.',
    silent: 'This recording is silent.',
    short: 'This recording is much shorter than the score.',
    'no-notes': 'This score has no notes to compare.',
    audio: 'This audio file could not be read.',
};

export class AutoMapError extends Error {
    constructor(code, message, detail) {
        super(detail || FAILURES[code] || message || 'Mapping failed.');
        this.name = 'AutoMapError';
        this.code = code;
    }
}

const aborted = () => new DOMException('Cancelled', 'AbortError');

/** Whether a recording can be mapped automatically: a local file, with a Guitar Pro score open. */
export function canAutoMap(media) {
    return Boolean(media?.kind === 'local' && media.audioId && typeof Worker !== 'undefined' && typeof OfflineAudioContext !== 'undefined'
        && window.gpApi?.score && getMidiTickLookup(window.gpApi) && window.alphaTab?.midi?.MidiFileGenerator);
}

function readScore(scoreBytes) {
    const { importer, midi, Settings } = window.alphaTab;
    if (scoreBytes) {
        const settings = new Settings();
        const score = importer.ScoreLoader.loadScoreFromBytes(scoreBytes, settings);
        const file = new midi.MidiFile();
        const generator = new midi.MidiFileGenerator(score, settings, new midi.AlphaSynthMidiFileHandler(file));
        generator.generate();
        const timeline = buildScoreTimeline(playedBarsFromLookup(generator.tickLookup), score.tempo);
        const notes = scoreNotes(file.events, timeline, { noteOn: midi.MidiEventType.NoteOn, noteOff: midi.MidiEventType.NoteOff });
        return { timeline, notes };
    }
    const api = window.gpApi;
    const timeline = buildScoreTimeline(playedBarsFromLookup(getMidiTickLookup(api)), api.score.tempo);
    const file = new midi.MidiFile();
    new midi.MidiFileGenerator(api.score, api.settings, new midi.AlphaSynthMidiFileHandler(file)).generate();
    const notes = scoreNotes(file.events, timeline, { noteOn: midi.MidiEventType.NoteOn, noteOff: midi.MidiEventType.NoteOff });
    return { timeline, notes };
}

/** The recording as mono samples. A stem set is the sum of its parts, decoded one at a time. */
async function readAudio(songKey, media, signal) {
    const ids = stemsOfMeta(getRecordingMeta(songKey, media))?.map((s) => s.audioId) || [media.audioId];
    const decoder = new OfflineAudioContext(1, 1, SAMPLE_RATE);
    let mix = new Float32Array(0);
    for (const id of ids) {
        if (signal?.aborted) throw aborted();
        let decoded;
        try {
            const file = await getAudioFile(id);
            const buffer = file?.data?.arrayBuffer ? await file.data.arrayBuffer() : file.data;
            // decodeAudioData takes the buffer over, and resamples to the context's rate
            decoded = await decoder.decodeAudioData(new Uint8Array(buffer).slice().buffer);
        } catch {
            throw new AutoMapError('audio');
        }
        if (decoded.length > mix.length) {
            const longer = new Float32Array(decoded.length);
            longer.set(mix);
            mix = longer;
        }
        for (let c = 0; c < decoded.numberOfChannels; c++) {
            const data = decoded.getChannelData(c);
            for (let i = 0; i < data.length; i++) mix[i] += data[i] / decoded.numberOfChannels;
        }
    }
    return mix;
}

function align(input, onProgress, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(aborted()); return; }
        const worker = new Worker(new URL('./align.worker.js', import.meta.url), { type: 'module' });
        const finish = (settle, value) => {
            signal?.removeEventListener('abort', cancel);
            worker.terminate();
            settle(value);
        };
        const cancel = () => finish(reject, aborted());
        signal?.addEventListener('abort', cancel);
        worker.onmessage = ({ data }) => {
            if (data.progress !== undefined) onProgress?.(data.progress);
            else if (data.error) finish(reject, new AutoMapError(data.error.code, data.error.message, data.error.detail));
            else finish(resolve, data.result);
        };
        worker.onerror = (e) => finish(reject, new AutoMapError('failed', e.message));
        worker.postMessage(input, [input.samples.buffer]);
    });
}

/**
 * Maps the open score to a local recording and saves the points. Points the person tapped or set stay; the points the
 * recording had before become its restore point when it has none.
 * A borderline result is saved as unchecked, for the person to keep or discard.
 * @returns {Promise<{ placed: number, total: number, doubtful: number, unchecked: boolean }>}
 * @throws {AutoMapError} nothing is saved then. An `AbortError` when cancelled.
 */
export async function autoMap(songKey, media, { scoreBytes, onProgress, signal } = {}) {
    const record = loadRecord(songKey, media);
    // Points shown from another tab or recording are not this recording's own, so they do not hold the run
    const own = record && !record.borrowed && !record.inherited && !record.mappingStale && record.anchorType === 'bar' ? record.points : [];
    // What discarding an unchecked result brings back: this recording's own points, or those from before the last unchecked run
    const held = record && !record.borrowed && !record.inherited ? record.points : [];
    const previous = uncheckedMap(songKey, media, held)?.previous ?? held;
    const { timeline, notes } = readScore(scoreBytes);
    onProgress?.(0);
    const samples = await readAudio(songKey, media, signal);
    onProgress?.(0.15);
    const result = await align({ timeline, notes, samples, sampleRate: SAMPLE_RATE, points: own }, (s) => onProgress?.(0.15 + s * 0.85), signal);
    if (!saveRecord(songKey, media, result.points, undefined, undefined, 'bar', { holdPrevious: true, autoMapVersion: AUTO_MAP_VERSION })) {
        throw new AutoMapError('failed', 'The mapping could not be saved.');
    }
    saveDoubts(songKey, media, result.doubtful);
    saveUnchecked(songKey, media, result.unchecked ? loadRecord(songKey, media)?.points : null, previous);
    window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    const placed = new Set(result.points.map((p) => `${p.barIndex}:${p.occurrence || 0}`)).size;
    return { placed, total: timeline.bars.length, doubtful: result.doubtful.length, unchecked: result.unchecked };
}
