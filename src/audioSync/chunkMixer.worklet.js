// audioSync/chunkMixer.worklet.js
// The audio-thread half of chunkedMixSource.js: it mixes stems that arrive a chunk at a time. There is one read position
// for all of them, so they cannot drift apart, and a chunk boundary is only the next sample. The position is in samples
// of the files; where the context's rate differs, or at a practice rate, it moves by a fraction and the samples between
// are interpolated (the pitch is put back afterwards by the stretcher, as for decodedMixSource.js).
// Parts marked `dry` (drums, which Transpose does not shift) go to a second output.
// A chunk that has not arrived stops the position until it does.
//
// Loaded as an audio worklet module from its own text, so it imports nothing. ChunkMixer is tested in Node.

const GAIN_TIME_S = 0.015; // long enough that switching a part does not click
const REPORT_EVERY_S = 0.25;

class ChunkMixer {
    constructor(post, contextRate) {
        this.post = post;
        this.contextRate = contextRate;
        this.chunks = new Map(); // index -> [[left, right] per part]
        this.gains = [];
        this.targets = [];
        this.dry = [];
        this.chunkLength = 1;
        this.total = 0;
        this.step = 1;
        this.pos = 0;
        this.gen = 0;
        this.playing = false;
        this.running = false; // false while waiting for a start time or a chunk
        this.stalled = false;
        this.startAt = 0;
        this.reportAt = 0;
    }

    message(m) {
        if (m.type === 'setup') {
            this.chunkLength = m.chunkLength;
            this.total = m.total;
            this.gains = m.gains.slice();
            this.targets = m.gains.slice();
            this.dry = m.dry || [];
        } else if (m.type === 'chunk') {
            this.chunks.set(m.index, m.parts);
        } else if (m.type === 'drop') {
            for (const i of m.indexes) this.chunks.delete(i);
        } else if (m.type === 'gain') {
            this.targets[m.part] = m.value;
            if (!this.playing) this.gains[m.part] = m.value;
        } else if (m.type === 'start') {
            this.gen = m.gen;
            this.pos = m.pos;
            this.step = m.step;
            this.startAt = m.when;
            this.playing = true;
            this.running = false;
            this.stalled = false;
            this.gains = this.targets.slice();
        } else if (m.type === 'stop') {
            this.playing = false;
        }
    }

    /** Whether the samples around position `pos` are here. The interpolation reads two past it. */
    ready(pos) {
        const i = Math.floor(pos);
        if (!this.chunks.has(Math.floor(i / this.chunkLength))) return false;
        const ahead = Math.min(i + 2, this.total - 1);
        return this.chunks.has(Math.floor(ahead / this.chunkLength));
    }

    sample(part, channel, i, fallback) {
        if (i < 0 || i >= this.total) return 0;
        const chunk = this.chunks.get(Math.floor(i / this.chunkLength));
        if (!chunk) return fallback;
        return chunk[part][channel][i % this.chunkLength] || 0;
    }

    /** Fills `left` and `right`, and the dry pair (all zeroed by the caller), for the block that starts at context time `time`. */
    render(left, right, time, dryLeft = left, dryRight = right) {
        if (!this.playing) return;
        const rate = this.contextRate;
        const smooth = 1 - Math.exp(-1 / (GAIN_TIME_S * rate));
        const from = this.running ? 0 : Math.max(0, Math.ceil((this.startAt - time) * rate - 1e-6));
        for (let n = from; n < left.length; n++) {
            if (this.pos >= this.total) {
                this.playing = false;
                this.post({ type: 'end', gen: this.gen });
                return;
            }
            if (!this.ready(this.pos)) {
                if (!this.stalled) {
                    this.stalled = true;
                    this.running = false;
                    this.startAt = 0;
                    this.post({ type: 'stall', gen: this.gen, pos: this.pos });
                }
                return;
            }
            if (!this.running) {
                this.running = true;
                this.stalled = false;
                this.reportAt = 0;
                this.post({ type: 'run', gen: this.gen, pos: this.pos, time: time + n / rate });
            }
            const i = Math.floor(this.pos);
            const t = this.pos - i;
            const chunk = this.chunks.get(Math.floor(i / this.chunkLength));
            const k = i % this.chunkLength;
            for (let p = 0; p < this.gains.length; p++) {
                const gain = this.gains[p] += (this.targets[p] - this.gains[p]) * smooth;
                if (gain < 1e-5) continue;
                const dry = this.dry[p];
                for (let c = 0; c < 2; c++) {
                    let v = chunk[p][c][k] || 0;
                    if (t > 1e-9) { // cubic (Catmull-Rom)
                        const a = this.sample(p, c, i - 1, v);
                        const b = this.sample(p, c, i + 1, v);
                        const d = this.sample(p, c, i + 2, b);
                        v += 0.5 * t * (b - a + t * (2 * a - 5 * v + 4 * b - d + t * (3 * (v - b) + d - a)));
                    }
                    (c ? (dry ? dryRight : right) : (dry ? dryLeft : left))[n] += v * gain;
                }
            }
            this.pos += this.step;
        }
        if (time >= this.reportAt) {
            this.reportAt = time + REPORT_EVERY_S;
            this.post({ type: 'position', gen: this.gen, pos: this.pos });
        }
    }
}

if (typeof registerProcessor === 'function') {
    registerProcessor('mt-chunk-mixer', class extends AudioWorkletProcessor {
        constructor() {
            super();
            this.closed = false;
            this.mixer = new ChunkMixer((m) => this.port.postMessage(m), sampleRate);
            this.port.onmessage = ({ data }) => { if (data.type === 'close') this.closed = true; else this.mixer.message(data); };
        }

        process(inputs, outputs) {
            const [[left, right], [dryLeft, dryRight]] = outputs;
            this.mixer.render(left, right, currentTime, dryLeft, dryRight);
            return !this.closed;
        }
    });
} else {
    globalThis.ChunkMixer = ChunkMixer; // for the Node test: a worklet module cannot be imported for its names there
}
