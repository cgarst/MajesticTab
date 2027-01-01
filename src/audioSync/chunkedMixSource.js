// audioSync/chunkedMixSource.js
// A MediaSource (see mediaSource.js) for a stem set: only a few seconds of each stem around the position are read and
// decoded, so it is ready almost at once and holds little memory. An audio worklet (chunkMixer.worklet.js) mixes them from one
// position, so the stems stay in step to the sample. Several audio elements cannot do that: they drift, and every seek
// that pulls one back is a hole in its sound (localMixSource.js, the last resort).
//
// It reads AAC in MP4 (mp4Frames.js). `ready()` rejects for anything else, and the caller falls back.
// Every part is decoded whether it is heard or not, so switching one on is only a change of gain.
// Memory: about 2 MB a stem for each of the few chunks held. The files stay where they are: a part is `{ size, read }`
// (audioFileStore.getAudioSource). A part with `data` holds its whole file.

import { getContext, loadSoundTouch, MIN_RATE, MAX_RATE, START_LEAD_S, TIME_EVENT_MS, MAX_EXTRAPOLATE_MS } from './decodedAudioSource.js';
import { connectPitchPath, clampTranspose } from './pitchPath.js';
import { MAX_LEVEL } from './decodedMixSource.js';
import { readAacTrack, readAacTrackFrom, sliceM4a, sliceM4aFrom } from './mp4Frames.js';
import { getMasterVolume, onMasterVolume } from '../utils/masterVolume.js';

export const CHUNK_SECONDS = 5;
const CHUNKS_AHEAD = 2;
const CHUNKS_BEHIND = 1;
const DECODE_TIMEOUT_MS = 15000;

const modules = new WeakMap(); // context -> the worklet's registration

function loadMixerNode(ctx) {
    if (!modules.has(ctx)) {
        const loading = (async () => {
            // Handed over as a blob so it loads the same way under every address scheme the app is served on
            const code = await (await fetch(new URL('./chunkMixer.worklet.js', import.meta.url))).text();
            const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
            try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
        })();
        loading.catch(() => modules.delete(ctx));
        modules.set(ctx, loading);
    }
    return modules.get(ctx).then(() => () => new AudioWorkletNode(ctx, 'mt-chunk-mixer', { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [2, 2] }));
}

// One context per sample rate: it decodes at the files' own rate, so nothing is resampled chunk by chunk
const decoders = new Map();
function defaultDecode(bytes, rate) {
    if (!decoders.has(rate)) decoders.set(rate, new OfflineAudioContext(2, 1, rate));
    let timer;
    const late = new Promise((_, reject) => {
        timer = setTimeout(() => { decoders.delete(rate); reject(new Error('The audio took too long to decode')); }, DECODE_TIMEOUT_MS);
    });
    return Promise.race([decoders.get(rate).decodeAudioData(bytes), late]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} spec `{ id, base, stems, mutableBase?, context?, loadStretcher?, loadMixer?, decode? }`
 *   base:  `{ id, name, type, size, read(start, end), durationMs }` or `{ …, data: ArrayBuffer }`, whose length is the length of the whole
 *   stems: `[{ id, name, type, data, durationMs, level? }]`, off until `setPartEnabled`
 *   A part with `unpitched: true` (drums) is left out of setTranspose's shift.
 *   mutableBase: true for a set of stems with no full mix, where the base part can be switched off too
 *   context, loadStretcher, loadMixer, decode: injected for tests
 * @returns the MediaSource, with `ready()`, `destroy()`, `parts()`, `setPartEnabled(id, on)` and `setPartLevel(id, level)`
 */
export function createChunkedMixSource({ id, base, stems = [], mutableBase = false, context, loadStretcher, loadMixer, decode = defaultDecode } = {}) {
    const ctx = context || getContext();
    const master = ctx.createGain();
    master.gain.value = getMasterVolume();
    master.connect(ctx.destination);
    const offVolume = onMasterVolume((v) => { master.gain.value = v; });

    const listeners = new Set();
    const emit = (type, detail = {}) => listeners.forEach((cb) => {
        try { cb({ type, ...detail }); } catch (e) { console.error('[Audio Mix] listener error:', e); }
    });

    const clampLevel = (v) => Math.min(MAX_LEVEL, Math.max(0, Number.isFinite(Number(v)) ? Number(v) : 1));
    const parts = [base, ...stems].map((file, i) => ({ file, base: i === 0, enabled: i === 0, level: clampLevel(file.level ?? 1), track: null }));
    const gainOf = (p) => (p.enabled ? p.level : 0);
    const byId = (partId) => parts.find((p) => p.file.id === partId);

    let node = null;
    let stretch = null;
    let SoundTouchNode = null;
    let fileRate = 0;
    let total = 0;          // samples
    let chunkLength = 0;
    let playing = false;
    let running = false;    // the worklet is producing sound from the anchor
    let stalled = false;
    let rate = 1;
    let semitones = 0;      // Transpose
    let offsetSec = 0;
    let anchorCtxTime = 0;
    let anchorDelaySec = 0;
    let gen = 0;
    let headSec = 0;        // where the worklet reads, ahead of what is heard by the stretcher's delay
    let timeTimer = null;
    let endTimer = null;
    let lastCtxTime = -1;
    let lastPerf = 0;
    let lastMs = 0;
    let destroyed = false;
    let failure = null;
    const held = new Set(); // chunk indexes the worklet has
    let pumping = null;

    const durationSec = () => (total ? total / fileRate : (base.durationMs || 0) / 1000);

    function contentSec() {
        if (!playing || !running) return offsetSec;
        let t = ctx.currentTime;
        const now = performance.now();
        if (t !== lastCtxTime) { lastCtxTime = t; lastPerf = now; }
        else t += Math.min(now - lastPerf, MAX_EXTRAPOLATE_MS) / 1000;
        return Math.min(offsetSec + Math.max(0, t - anchorCtxTime - anchorDelaySec) * rate, durationSec());
    }

    const setStalled = (value) => {
        if (stalled === value) return;
        stalled = value;
        emit('buffering', { buffering: value });
    };

    async function decodeChunk(index) {
        const from = index * chunkLength;
        return Promise.all(parts.map(async ({ file, track }) => {
            const left = new Float32Array(chunkLength);
            const right = new Float32Array(chunkLength);
            if (from < track.length) {
                const slice = file.read ? await sliceM4aFrom(file, track, from, chunkLength) : sliceM4a(track, from, chunkLength);
                const buffer = await decode(slice.bytes, fileRate);
                // A decoder that trimmed or padded the frames would put every later sample in the wrong place
                if (buffer.length !== slice.decodedLength) throw new Error('This device does not decode the audio in parts as expected');
                const first = buffer.getChannelData(0);
                const second = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : first;
                left.set(first.subarray(slice.skip, slice.skip + slice.take));
                right.set(second.subarray(slice.skip, slice.skip + slice.take));
            }
            return [left, right];
        }));
    }

    /** The chunk indexes wanted for the position, the one being read first. */
    function wanted() {
        const current = Math.floor((playing ? headSec : offsetSec) * fileRate / chunkLength);
        const count = Math.ceil(total / chunkLength);
        const out = [];
        for (let i = current; i <= current + CHUNKS_AHEAD && i < count; i++) out.push(i);
        if (current - CHUNKS_BEHIND >= 0) out.push(current - CHUNKS_BEHIND);
        return out;
    }

    function dropUnwanted() {
        const keep = new Set(wanted());
        const indexes = [...held].filter((i) => !keep.has(i));
        if (!indexes.length) return;
        indexes.forEach((i) => held.delete(i));
        node.port.postMessage({ type: 'drop', indexes });
    }

    async function load(index) {
        const decoded = await decodeChunk(index);
        if (destroyed) return;
        held.add(index);
        node.port.postMessage({ type: 'chunk', index, parts: decoded }, decoded.flatMap((p) => p.map((c) => c.buffer)));
    }

    /** Decodes what is wanted and missing, one chunk at a time, looking again after each: a seek changes what comes first. */
    function pump() {
        if (!node || destroyed || failure) return Promise.resolve();
        pumping ||= (async () => {
            let tries = 0;
            for (;;) {
                if (destroyed) return;
                dropUnwanted();
                const next = wanted().find((i) => !held.has(i));
                if (next === undefined) return;
                try {
                    await load(next);
                    tries = 0;
                } catch (e) {
                    if (++tries < 2) continue;
                    failure = e;
                    console.warn('[Audio Mix] could not decode the stems:', e.message);
                    api.pause();
                    return;
                }
            }
        })().finally(() => { pumping = null; });
        return pumping;
    }

    function disconnectStretch() {
        if (stretch) { stretch.disconnect(); stretch = null; }
    }

    function startNodes() {
        clearTimeout(endTimer);
        node.disconnect();
        disconnectStretch();
        // The mixer's second output carries the unpitched parts
        stretch = connectPitchPath({
            ctx, SoundTouchNode, rate, semitones, out: master,
            wet: (n) => node.connect(n, 0), dry: parts.some((p) => p.file.unpitched) ? (n) => node.connect(n, 1) : null,
        });
        anchorDelaySec = stretch.delaySec;
        running = false;
        lastCtxTime = -1;
        headSec = offsetSec;
        gen++;
        node.port.postMessage({ type: 'start', gen, pos: offsetSec * fileRate, step: rate * fileRate / ctx.sampleRate, when: ctx.currentTime + START_LEAD_S });
        pump();
    }

    function stopNodes() {
        clearTimeout(endTimer);
        gen++;
        running = false;
        node?.port.postMessage({ type: 'stop' });
        node?.disconnect();
        disconnectStretch();
    }

    function stop() {
        playing = false;
        stopNodes();
        clearInterval(timeTimer);
        timeTimer = null;
        setStalled(false);
        emit('state', { playing: false });
    }

    function onWorklet(m) {
        if (m.gen !== gen || !playing) return;
        if (m.type === 'run') {
            offsetSec = m.pos / fileRate;
            anchorCtxTime = m.time;
            lastCtxTime = -1;
            running = true;
            setStalled(false);
        } else if (m.type === 'stall') {
            offsetSec = contentSec();
            running = false;
            headSec = m.pos / fileRate;
            setStalled(true);
            pump();
        } else if (m.type === 'position') {
            headSec = m.pos / fileRate;
            pump();
        } else if (m.type === 'end') {
            // the stretcher still holds the last of it
            endTimer = setTimeout(() => {
                offsetSec = durationSec();
                stop();
                emit('ended');
            }, anchorDelaySec * 1000);
        }
    }

    const api = {
        kind: 'local',
        id,
        get durationMs() { return durationSec() ? durationSec() * 1000 : null; },
        capabilities: { waveform: false, preciseClock: true, pitchPreservedRate: true, multiPart: true },
        getTimeMs() {
            const ms = contentSec() * 1000;
            if (playing && ms < lastMs && lastMs - ms < 40) return lastMs;
            lastMs = ms;
            return ms;
        },
        seek(ms) {
            offsetSec = Math.min(Math.max(0, ms) / 1000, durationSec());
            lastMs = offsetSec * 1000;
            if (playing) startNodes(); else pump();
            emit('time');
        },
        async play() {
            if (!node) throw new Error('The audio is not ready');
            if (ctx.state !== 'running') await ctx.resume();
            if (playing) return;
            if (offsetSec >= durationSec() - 0.01) offsetSec = 0;
            failure = null;
            playing = true;
            startNodes();
            clearInterval(timeTimer);
            timeTimer = setInterval(() => { emit('time'); pump(); }, TIME_EVENT_MS);
            emit('state', { playing: true });
        },
        pause() {
            if (!playing) return;
            offsetSec = contentSec();
            stop();
        },
        setRate(r) {
            const next = Math.min(MAX_RATE, Math.max(MIN_RATE, Number(r) || 1));
            if (next === rate) return;
            offsetSec = contentSec();
            rate = next;
            if (playing) startNodes();
            emit('rate', { rate });
        },
        /** Shifts the pitch by whole semitones, for a tab that is transposed. */
        setTranspose(n) {
            const next = clampTranspose(n);
            if (next === semitones) return;
            offsetSec = contentSec();
            semitones = next;
            if (playing) startNodes();
        },
        getRate: () => rate,
        isPlaying: () => playing,
        isBuffering: () => stalled,
        on(cb) {
            listeners.add(cb);
            return () => listeners.delete(cb);
        },
        get error() { return failure; },

        /** The parts, base first: `[{ id, name, base, enabled, level, loading }]`. */
        parts: () => parts.map((p) => ({ id: p.file.id, name: p.file.name, base: p.base, enabled: p.enabled, level: p.level, loading: false })),

        async setPartEnabled(partId, on) {
            const p = byId(partId);
            if (!p || p.enabled === Boolean(on) || (p.base && !mutableBase)) return;
            p.enabled = Boolean(on);
            node?.port.postMessage({ type: 'gain', part: parts.indexOf(p), value: gainOf(p) });
            emit('parts');
        },

        setPartLevel(partId, level) {
            const p = byId(partId);
            if (!p) return;
            p.level = clampLevel(level);
            node?.port.postMessage({ type: 'gain', part: parts.indexOf(p), value: gainOf(p) });
            emit('parts');
        },

        /** Reads the files and decodes their first chunk. Rejects when they cannot be played in parts. */
        async ready() {
            if (node) return this.durationMs;
            for (const p of parts) p.track = p.file.read ? await readAacTrackFrom(p.file) : readAacTrack(p.file.data);
            fileRate = parts[0].track.rate;
            if (parts.some((p) => p.track.rate !== fileRate)) throw new Error('The stems have different sample rates');
            total = parts[0].track.length;
            chunkLength = CHUNK_SECONDS * fileRate;
            SoundTouchNode = await (loadStretcher ? loadStretcher(ctx) : loadSoundTouch(ctx));
            const createNode = await (loadMixer || loadMixerNode)(ctx);
            if (destroyed) return this.durationMs;
            node = createNode();
            node.port.onmessage = ({ data }) => onWorklet(data);
            node.port.postMessage({ type: 'setup', chunkLength, total, gains: parts.map(gainOf), dry: parts.map((p) => Boolean(p.file.unpitched)) });
            await load(Math.floor(offsetSec * fileRate / chunkLength));
            pump();
            return this.durationMs;
        },
        destroy() {
            destroyed = true;
            playing = false;
            stopNodes();
            clearInterval(timeTimer);
            node?.port.postMessage({ type: 'close' });
            node = null;
            held.clear();
            master.disconnect();
            listeners.clear();
            offVolume();
        }
    };
    return api;
}
