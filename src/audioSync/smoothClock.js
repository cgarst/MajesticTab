// smoothClock.js
// Evens out a recording's clock for drawing. The audio clock moves in blocks and is read at uneven moments within a
// frame, so a cursor placed straight from it shakes. This advances by the time between frames and leans gently toward
// the audio clock; a real jump (a seek, a stall) is taken at once. Pure: no DOM or AlphaTab access.

const SETTLE_MS = 250;  // time constant of the lean toward the audio clock
const SNAP_MS = 80;     // an error beyond this (wall clock) is a jump, not jitter

export function createSmoothClock() {
    let value = null;
    let at = 0;
    return {
        /**
         * @param {number} measured recording time (ms) the audio clock gives for the moment `atMs`
         * @param {number} atMs wall clock of the frame being drawn
         * @param {{ rate?: number, hold?: boolean }} [opts] `hold`: the recording time is standing still on purpose
         * @returns {number} the recording time to draw
         */
        update(measured, atMs, { rate = 1, hold = false } = {}) {
            const dt = Math.max(0, atMs - at);
            at = atMs;
            if (value === null || hold) { value = measured; return value; }
            const predicted = value + dt * rate;
            const error = measured - predicted;
            if (Math.abs(error) > SNAP_MS * rate) value = measured;
            else value = Math.max(value, predicted + error * (1 - Math.exp(-dt / SETTLE_MS))); // never a step back
            return value;
        },
        reset() { value = null; }
    };
}
