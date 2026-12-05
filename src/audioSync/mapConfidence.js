// mapConfidence.js
// Which bars of an automatic mapping are worth checking: how likely each is to be over 100 ms off, from what the aligner
// saw around it. A logistic model, fitted to mappings whose right answer was known (support/tools/autosync-fit.mjs
// prints the weights). Pure, unit tested in tests/audioSync/align.test.mjs.

/** A bar at least this likely to be off is worth checking. */
export const DOUBT_AT = 0.35;

const NEIGHBOURS = 3;       // bars either side that say how the passage as a whole went

// A bar's own signals, from what `autoAlign` measured
export const OWN = {
    // How much more a path costs that passes this bar's start 80, 240 and 600 ms from where the best one does
    margin80: (s) => Math.sqrt(s.margin80),
    margin240: (s) => Math.sqrt(s.margin240),
    margin600: (s) => Math.sqrt(Math.min(s.margin600, 50)),
    // The share of the score's note starts around the bar that have a sound where the path puts them, and how they scatter
    share: (s) => s.onsets / Math.max(1, s.near),
    spread: (s) => s.spread / 70,
    snapped: (s) => s.snapped,
    edge: (s) => Math.exp(-s.edge / 2),
};
export const NEAR = ['margin80', 'margin240', 'share', 'spread', 'snapped'];

export const MODEL = {
    bias: 2.3519,
    weights: {
        margin80: -0.1612,
        margin240: -0.1386,
        margin600: -0.2030,
        share: 0.0220,
        spread: 0.2940,
        snapped: -0.1857,
        edge: 1.0096,
        near_margin80: -0.1808,
        near_margin240: -0.1791,
        near_share: 0.1218,
        near_spread: 0.9770,
        near_snapped: -0.3559,
    },
};

/** The model's inputs for each of `bars` (the signals of the placed bars, in order). */
export function confidenceInputs(bars) {
    const own = bars.map((s) => Object.fromEntries(Object.entries(OWN).map(([name, read]) => [name, read(s)])));
    return own.map((inputs, i) => {
        const around = own.slice(Math.max(0, i - NEIGHBOURS), i + NEIGHBOURS + 1);
        const out = { ...inputs };
        for (const name of NEAR) out[`near_${name}`] = around.reduce((sum, o) => sum + o[name], 0) / around.length;
        return out;
    });
}

/** For each of `bars`, how likely it is to be over 100 ms off, 0 to 1. */
export function doubtOf(bars, model = MODEL) {
    return confidenceInputs(bars).map((inputs) => {
        let z = model.bias;
        for (const [name, value] of Object.entries(inputs)) z += (model.weights[name] || 0) * value;
        return 1 / (1 + Math.exp(-z));
    });
}
