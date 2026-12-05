// Fits the model that says which bars of an automatic mapping are worth checking (src/audioSync/mapConfidence.js).
//
//   node support/tools/autosync-eval.mjs <folder of .mpak files> --json out.json
//   node support/tools/autosync-fit.mjs out.json
//
// It prints how well the flags do on songs left out of the fitting (five folds by song), then the weights fitted to all
// of them, to paste into MODEL.

import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { confidenceInputs, DOUBT_AT } from '../../src/audioSync/mapConfidence.js';

const OFF_MS = 100;
const FOLDS = 5;
const L2 = 0.03;

const file = process.argv[2];
if (!file) { console.error('usage: node support/tools/autosync-fit.mjs <json from autosync-eval.mjs>'); process.exit(2); }
const songs = JSON.parse(await fs.readFile(file, 'utf8')).filter((s) => s.samples?.length);

let names = null;
const rows = songs.flatMap((song) => {
    const fold = createHash('md5').update(song.name).digest()[0] % FOLDS;
    return confidenceInputs(song.samples.map((s) => s.signals)).map((inputs, i) => {
        names ||= Object.keys(inputs);
        return { x: names.map((n) => inputs[n]), y: Math.abs(song.samples[i].error) > OFF_MS ? 1 : 0, fold };
    });
});

/** Logistic regression by gradient descent (Adam) on standardised inputs. */
function fit(train) {
    const width = names.length;
    const mean = new Float64Array(width);
    const spread = new Float64Array(width);
    for (const r of train) r.x.forEach((v, i) => { mean[i] += v / train.length; });
    for (const r of train) r.x.forEach((v, i) => { spread[i] += (v - mean[i]) ** 2 / train.length; });
    spread.forEach((v, i) => { spread[i] = Math.sqrt(v) || 1; });
    const x = train.map((r) => Float64Array.from(r.x, (v, i) => (v - mean[i]) / spread[i]));
    const w = new Float64Array(width + 1);
    const m = new Float64Array(width + 1);
    const v = new Float64Array(width + 1);
    for (let step = 1; step <= 400; step++) {
        const g = new Float64Array(width + 1);
        for (let n = 0; n < x.length; n++) {
            let z = w[width];
            for (let i = 0; i < width; i++) z += w[i] * x[n][i];
            const d = (1 / (1 + Math.exp(-z)) - train[n].y) / x.length;
            for (let i = 0; i < width; i++) g[i] += d * x[n][i];
            g[width] += d;
        }
        for (let i = 0; i <= width; i++) {
            if (i < width) g[i] += L2 * w[i];
            m[i] = 0.9 * m[i] + 0.1 * g[i];
            v[i] = 0.999 * v[i] + 0.001 * g[i] * g[i];
            w[i] -= 0.05 * (m[i] / (1 - 0.9 ** step)) / (Math.sqrt(v[i] / (1 - 0.999 ** step)) + 1e-8);
        }
    }
    const weights = Array.from({ length: width }, (_, i) => w[i] / spread[i]);
    const bias = w[width] - weights.reduce((sum, value, i) => sum + value * mean[i], 0);
    return { bias, weights, doubt: (inputs) => 1 / (1 + Math.exp(-(bias + inputs.reduce((sum, value, i) => sum + value * weights[i], 0)))) };
}

for (let fold = 0; fold < FOLDS; fold++) {
    const model = fit(rows.filter((r) => r.fold !== fold));
    for (const r of rows.filter((o) => o.fold === fold)) r.doubt = model.doubt(r.x);
}
const bad = rows.filter((r) => r.y).length;
console.log(`${songs.length} songs, ${rows.length} bars, ${bad} off by over ${OFF_MS} ms`);
for (const at of [0.25, DOUBT_AT, 0.45]) {
    const flagged = rows.filter((r) => r.doubt >= at);
    const hit = flagged.filter((r) => r.y).length;
    console.log(`doubt >= ${at}: flags ${(100 * flagged.length / rows.length).toFixed(1)}% of bars; ${(100 * hit / flagged.length).toFixed(0)}% of the flagged are off; ${(100 * hit / bad).toFixed(0)}% of those off are flagged`);
}
const model = fit(rows);
console.log(`\nexport const MODEL = {\n    bias: ${model.bias.toFixed(4)},\n    weights: {\n${names.map((n, i) => `        ${n}: ${model.weights[i].toFixed(4)},`).join('\n')}\n    },\n};`);
