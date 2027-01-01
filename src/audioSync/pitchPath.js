// audioSync/pitchPath.js
// The way from a source's nodes to its output, through SoundTouch when the practice rate or Transpose asks for it. The
// source plays at the practice rate, which moves the pitch with it; the stretcher puts the pitch back, and adds the
// shift of a tab that is transposed to the player's tuning. At 100% and no shift there is no stretcher in the path.
//
// Drums have no key, so a shift goes round them (`dry`). They still have to be heard in step with the rest, which the
// stretcher holds back, so they are delayed by as much.

import { stretchDelayMs } from './decodedAudioSource.js';

export const MAX_TRANSPOSE = 12;
export const clampTranspose = (n) => Math.min(MAX_TRANSPOSE, Math.max(-MAX_TRANSPOSE, Math.round(Number(n)) || 0));

// The stretcher's hold when it lowers the pitch or leaves it, which is flat: 119 to 124 ms from -9 semitones to 0 in
// its processor run over noise bursts, at 44.1 and 48 kHz. Raising it by p is what a practice rate of 1/p asks for, so
// that side is stretchDelayMs's table.
const LOWERING_DELAY_MS = 122;

/** How long a stretcher that plays at `rate` and shifts by `semitones` holds its output back. */
export function pitchDelayMs(rate, semitones = 0) {
    return stretchDelayMs(rate / 2 ** (semitones / 12)) || LOWERING_DELAY_MS;
}

/**
 * Connects a source to `out`.
 * @param o.wet, o.dry `(node) => void`, connects the parts that have a key, and those that have none (optional), to a node
 * @returns `{ delaySec, disconnect() }`: how far what is heard lags what the source plays
 */
export function connectPitchPath({ ctx, SoundTouchNode, rate, semitones = 0, wet, dry = null, out }) {
    if (!SoundTouchNode || (rate === 1 && !semitones)) {
        wet(out);
        dry?.(out);
        return { delaySec: 0, disconnect() {} };
    }
    const made = [];
    const stretcher = (shift) => {
        const node = new SoundTouchNode({ context: ctx });
        node.playbackRate.value = rate;
        node.pitch.value = 2 ** (shift / 12);
        made.push(node);
        return node;
    };
    const delayed = (sec) => {
        if (sec <= 0) return out;
        const node = ctx.createDelay(1);
        node.delayTime.value = sec;
        node.connect(out);
        made.push(node);
        return node;
    };
    const main = stretcher(semitones);
    const wetSec = pitchDelayMs(rate, semitones) / 1000;
    wet(main);
    let delaySec = wetSec;
    if (!dry || !semitones) {
        dry?.(main);
        main.connect(out);
    } else if (rate === 1) {
        main.connect(out);
        dry(delayed(wetSec));
    } else {
        const drySec = pitchDelayMs(rate) / 1000;
        const plain = stretcher(0);
        dry(plain);
        delaySec = Math.max(wetSec, drySec);
        main.connect(delayed(delaySec - wetSec));
        plain.connect(delayed(delaySec - drySec));
    }
    return { delaySec, disconnect() { made.forEach((n) => n.disconnect()); } };
}
