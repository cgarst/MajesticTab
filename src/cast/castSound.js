// castSound.js
// What the TV hears. It follows the sound the person has chosen: the Synth, or the Original (a recording, or the stems of a
// set, each part at its level and mute, and the Full band / Backing / Guitars choice that decides which are on). The phone
// mixes it, so the TV is sent one finished audio track and the cursor follows the recording's own sync points.
//
// A YouTube video has no audio the app can read; it is reported with a reason instead of casting the wrong sound.

import { embeddedMix, getActiveRecording, getEmbeddedSyncPoints, getRealAudioActiveSource, prepareRealAudio } from '../audioSync/realAudioController.js';
import { decodeAudio } from '../audioSync/audioDecode.js';
import { getAudioFile } from '../audioSync/audioFileStore.js';
import { getScoreContext } from '../audioSync/audioSyncController.js';
import { resolvePoints } from '../audioSync/pointCheck.js';
import { loadRecord } from '../audioSync/syncStore.js';
import { mediaToScore, scoreToMedia } from '../audioSync/syncMap.js';
import { scoreMsToTick, tickToScoreMs } from '../audioSync/scorePositions.js';
import { getSelectedSoundFontIds, getSoundFontStrict } from '../soundFontStore.js';
import { getSongKey } from '../soundPlayer.js';
import { getMixerTracks, onMixerChange, synthPlayerState } from '../gpProcessor/gpPlayer.js';
import { scheduleClickSound } from '../metronome/clickSound.js';

export const RATE = 48000;

const originalSelected = () => Boolean(document.getElementById('mobileYtToggleBtn')?.classList.contains('active-audio-mode'));

/**
 * Which sound the cast should carry now: `{ kind: 'synth' }`, `{ kind: 'recording', recording }`, or
 * `{ kind: 'unavailable', reason }` for an Original the phone cannot mix (the cast then plays the Synth, and says so).
 */
export function chooseSound() {
    if (!originalSelected()) return { kind: 'synth' };
    const source = getRealAudioActiveSource();
    if (source === 'youtube') return { kind: 'unavailable', reason: 'The sound is a YouTube video, which cannot be sent to a TV' };
    const recording = getActiveRecording();
    if (!recording?.source) return { kind: 'unavailable', reason: 'The recording is not ready', loading: true };
    return { kind: 'recording', recording };
}

/** Loads the Original's recording if that is the chosen sound, so that it is there to be mixed. */
export async function readySound() {
    if (originalSelected()) await prepareRealAudio();
}

/**
 * What is heard now as a comparable string: the cast is mixed again only when it differs. Null while a recording is still
 * loading, which is not a change of sound.
 */
export function soundSignature() {
    const choice = chooseSound();
    if (choice.loading) return null;
    const metronome = synthPlayerState.metronomeEnabled ? [synthPlayerState.metronomeWithoutDrums] : false;   // mixed into the sound
    if (choice.kind === 'recording') {
        const { kind, media, source } = choice.recording;
        const parts = source.parts?.().filter((p) => p.enabled).map((p) => [p.id, p.level]) || [];
        const points = kind === 'embedded' ? getEmbeddedSyncPoints() : loadRecord(getSongKey(), media)?.points;
        return JSON.stringify(['recording', kind, media?.audioId || '', parts, points || null, metronome]);
    }
    const score = window.gpApi?.score;
    return JSON.stringify(['synth', getMixerTracks().map((t) => [t.index, Boolean(t.mute), Boolean(t.solo), t.volume]),
        (score?.tracks || []).map((t) => (t.staves || []).map((staff) => [staff.stringTuning?.tunings, staff.capo])),   // a retune sounds different
        getSelectedSoundFontIds(), getSoundFontStrict(), metronome]);
}

let clicks = null;
/** The app's two metronome clicks as mono samples, the same sound the player makes. */
export function clickSamples() {
    const render = async (accent) => {
        const context = new OfflineAudioContext(1, Math.ceil(RATE * 0.06), RATE);
        scheduleClickSound(context, 0, accent);
        return (await context.startRendering()).getChannelData(0);
    };
    clicks ||= Promise.all([render(true), render(false)]).then(([accent, normal]) => ({ accent, normal }))
        .catch((error) => { clicks = null; throw error; });
    return clicks;
}

/** A label for the cast's status line. */
export function soundLabel(choice) {
    return choice.kind === 'recording' ? 'Original' : 'Synth';
}

/** Calls `cb` when something that changes what the TV should hear changes: the sound, a stem or a mixer strip. Returns the stop function. */
export function watchSound(cb) {
    const stops = [];
    const watch = (id, options) => {
        const el = document.getElementById(id);
        if (!el) return;
        const observer = new MutationObserver(cb);
        observer.observe(el, options);
        stops.push(() => observer.disconnect());
    };
    watch('mobileYtToggleBtn', { attributes: true, attributeFilter: ['class'] });
    watch('mobileSynthToggleBtn', { attributes: true, attributeFilter: ['class'] });
    watch('ytDropdownPanel', { attributes: true, attributeFilter: ['data-rec-source'] });
    stops.push(onMixerChange(cb));
    // The stems: a part switched on or off, or a level moved, is announced by the source itself
    let off = () => {};
    const follow = () => {
        off();
        const choice = chooseSound();
        off = choice.kind === 'recording' && choice.recording.source.on ? choice.recording.source.on((e) => { if (e.type === 'parts') cb(); }) : () => {};
    };
    follow();
    const rewatch = () => { follow(); };
    window.addEventListener('majestictab:stem-mutes', cb);
    stops.push(() => window.removeEventListener('majestictab:stem-mutes', cb));
    const poll = setInterval(rewatch, 2000);
    stops.push(() => { clearInterval(poll); off(); });
    return () => stops.forEach((stop) => stop());
}

/**
 * The audio files that are heard now, each with its level: the stems that are switched on, or the one recording. They are read
 * from the app's storage whatever the player uses to play them (a long or many-part set is streamed, not held decoded).
 */
async function filesOf(recording) {
    if (recording.kind === 'embedded') {
        const mix = embeddedMix();
        return mix ? [{ level: 1, read: () => mix.data.arrayBuffer() }] : [];
    }
    const fromStore = (id, level) => ({ level, read: async () => (await getAudioFile(id))?.data });
    const parts = recording.source.parts?.();
    if (parts?.length) return parts.filter((p) => p.enabled && p.level > 0).map((p) => fromStore(p.id, p.level));
    return [fromStore(recording.media.audioId, 1)];
}

/** Adds `buffer` at `level` into one-second interleaved stereo chunks, which grow to hold the longest file. */
function addInto(chunks, buffer, level) {
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
    for (let at = 0, c = 0; at < buffer.length; at += RATE, c++) {
        const n = Math.min(RATE, buffer.length - at);
        if (!chunks[c] || chunks[c].length < n * 2) {
            const grown = new Float32Array(n * 2);
            if (chunks[c]) grown.set(chunks[c]);
            chunks[c] = grown;
        }
        const out = chunks[c];
        for (let i = 0; i < n; i++) {
            out[2 * i] += left[at + i] * level;
            out[2 * i + 1] += right[at + i] * level;
        }
    }
}

/**
 * The recording as the TV will hear it: its mix at 48 kHz, and how its time and the score's ticks map to one another through
 * the recording's sync points (`mapped`; without
 * them its time is spread evenly over the score). One file is decoded at a time, so a set of stems costs a phone no more memory than one of
 * them and the mix. Rejects when there are no sync points (the cursor would have nowhere to go).
 * @returns {Promise<{ chunks: Float32Array[], endMs: number, tickAt: (ms: number) => number, msAt: (tick: number) => number }>}
 */
export async function mixRecording(recording, { signal, report = () => {} } = {}) {
    const context = getScoreContext();
    if (!context) throw new Error('The tab is not ready');
    const stored = recording.kind === 'embedded' ? getEmbeddedSyncPoints() : loadRecord(getSongKey(), recording.media)?.points;
    const points = stored?.length ? resolvePoints(context.timeline, stored) : [];
    const mapped = points.length > 0;

    const files = await filesOf(recording);
    if (!files.length) throw new Error('Every part of the recording is switched off');
    const decoder = new OfflineAudioContext(2, 1, RATE);   // decoding with it gives samples at the TV's rate
    const chunks = [];
    for (let i = 0; i < files.length; i++) {
        const data = await files[i].read();
        if (!data) throw new Error('A file of the recording could not be read');
        const buffer = await decodeAudio(data, { context: decoder, wanted: () => !signal?.aborted });
        if (signal?.aborted || !buffer) throw new DOMException('Cancelled', 'AbortError');
        addInto(chunks, buffer, files[i].level);
        report((i + 1) / files.length);
    }
    // The TV's own volume is the volume: only the mix of the parts is sent, kept from clipping
    let frames = 0;
    for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i++) if (chunk[i] > 1) chunk[i] = 1; else if (chunk[i] < -1) chunk[i] = -1;
        frames += chunk.length / 2;
    }
    const endMs = (frames / RATE) * 1000;
    // Without map points nothing says where in the score the recording is: the pages move through it evenly, with no cursor
    const bars = window.gpApi.score.masterBars;
    const endTick = bars[bars.length - 1].start + bars[bars.length - 1].calculateDuration();
    return {
        chunks,
        endMs,
        mapped,
        tickAt: mapped ? (ms) => scoreMsToTick(context.timeline, mediaToScore(points, ms)) : (ms) => (Math.min(endMs, Math.max(0, ms)) / endMs) * endTick,
        msAt: mapped ? (tick) => scoreToMedia(points, tickToScoreMs(context.timeline, tick)) : (tick) => (Math.min(endTick, Math.max(0, tick)) / endTick) * endMs,
    };
}
