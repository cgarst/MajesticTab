// bridgeTap.worklet.js
// Hands what reaches it to the bridge's worker (audioBridge.js), a few milliseconds at a time, as interleaved stereo.

const FRAMES = 256;

class RigTap extends AudioWorkletProcessor {
    constructor() {
        super();
        this.block = new Float32Array(FRAMES * 2);
        this.filled = 0;
        this.to = null;
        this.stopped = false;
        this.port.onmessage = (event) => {
            if (event.data === 'stop') this.stopped = true;
            else this.to = event.ports[0];
        };
    }

    process(inputs, outputs) {
        const [left, right = left] = inputs[0];
        const frames = outputs[0][0].length;
        // With nothing connected there are no channels; silence is still sent, to keep the rig's buffer level
        for (let i = 0; i < frames; i++) {
            this.block[2 * this.filled] = left ? left[i] : 0;
            this.block[2 * this.filled + 1] = right ? right[i] : 0;
            if (++this.filled === FRAMES) {
                this.to?.postMessage(this.block, [this.block.buffer]);
                this.block = new Float32Array(FRAMES * 2);
                this.filled = 0;
            }
        }
        return !this.stopped;
    }
}

registerProcessor('rig-tap', RigTap);
