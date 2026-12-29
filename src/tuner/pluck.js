// pluck.js
// The tuner's reference sound: one string plucked twice. Pure, no DOM (tests/tunerPitch.test.mjs).
//
// Harmonics are summed rather than a delay line used (Karplus-Strong), so the pitch is exact. They carry the low strings
// on small speakers, and the higher ones die away sooner, as on a string.

export const PLUCK_SECONDS = 2.8;
export const PLUCKS = 2;

const HARMONICS = [1, 0.7, 0.5, 0.35, 0.2, 0.1, 0.05];
const ATTACK_S = 0.004;
const RELEASE_S = 0.03;     // the second pluck stops the first, as a finger on the string would
const PEAK = 0.5;

export function pluckSamples(freq, sampleRate) {
    const length = Math.round(PLUCK_SECONDS * sampleRate);
    const one = new Float32Array(length);
    HARMONICS.forEach((level, k) => {
        const h = k + 1;
        if (freq * h >= sampleRate / 2) return;
        const step = 2 * Math.PI * freq * h / sampleRate;
        const fade = Math.exp(-(0.75 + 0.45 * k) / sampleRate);
        let gain = level;
        for (let i = 0; i < length; i++) {
            one[i] += gain * Math.sin(step * i);
            gain *= fade;
        }
    });

    let peak = 0;
    for (let i = 0; i < length; i++) {
        const t = i / sampleRate;
        one[i] *= Math.min(1, t / ATTACK_S, (PLUCK_SECONDS - t) / RELEASE_S);
        peak = Math.max(peak, Math.abs(one[i]));
    }

    const all = new Float32Array(length * PLUCKS);
    for (let i = 0; i < length; i++) one[i] *= PEAK / peak;
    for (let p = 0; p < PLUCKS; p++) all.set(one, p * length);
    return all;
}
