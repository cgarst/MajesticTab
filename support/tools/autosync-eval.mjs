// Measures automatic mapping (src/audioSync/align.js) against packs whose mapping is already known.
//
//   node support/tools/autosync-eval.mjs <folder of .mpak files> [--limit N] [--every N] [--match text] [--json out.json]
//
// Each pack needs a Guitar Pro primary score with mapped bar points and local audio. A pack of stems is summed into a
// full mix with ffmpeg, in a temporary directory outside the folder. The packs are only ever read.
// AlphaTab comes from build/tauri/node_modules. The --json output is what autosync-fit.mjs reads.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';

import { openMpak, placeBarTimes } from '../../src/mpak/core/index.js';
import { buildScoreTimeline, playedBarsFromLookup } from '../../src/audioSync/scorePositions.js';
import { scoreNotes } from '../../src/audioSync/scoreEvents.js';
import { autoAlign } from '../../src/audioSync/align.js';
import { SAMPLE_RATE } from '../../src/audioSync/alignFeatures.js';

const run = promisify(execFile);
const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const alphaTab = await import(pathToFileURL(path.join(repo, 'build/tauri/node_modules/@coderline/alphatab/dist/alphaTab.mjs')));

const args = process.argv.slice(2);
const option = (name, fallback = null) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const limit = Number(option('--limit', Infinity));
const every = Number(option('--every', 1));
const match = option('--match', '').toLowerCase();
const jsonOut = option('--json');
const folder = args[0];
if (!folder) { console.error('usage: node support/tools/autosync-eval.mjs <folder> [--limit N] [--every N] [--match text] [--json out.json]'); process.exit(2); }

/** A read-only ByteSource over a file. */
async function fileSource(file) {
    const handle = await fs.open(file, 'r');
    const { size } = await handle.stat();
    return {
        size,
        read: async (start, end) => {
            const out = new Uint8Array(Math.max(0, Math.min(end, size) - start));
            let done = 0;
            while (done < out.length) {
                const { bytesRead } = await handle.read(out, done, out.length - done, start + done);
                if (!bytesRead) break;
                done += bytesRead;
            }
            return out.subarray(0, done);
        },
        close: () => handle.close(),
    };
}

function readScore(bytes) {
    const settings = new alphaTab.Settings();
    const score = alphaTab.importer.ScoreLoader.loadScoreFromBytes(bytes, settings);
    const midi = new alphaTab.midi.MidiFile();
    const generator = new alphaTab.midi.MidiFileGenerator(score, settings, new alphaTab.midi.AlphaSynthMidiFileHandler(midi));
    generator.generate();
    const timeline = buildScoreTimeline(playedBarsFromLookup(generator.tickLookup), score.tempo);
    const notes = scoreNotes(midi.events, timeline, { noteOn: alphaTab.midi.MidiEventType.NoteOn, noteOff: alphaTab.midi.MidiEventType.NoteOff });
    return { timeline, notes };
}

/** The pack's full mix as mono float samples: its full recording, or the sum of its stems. */
async function mixOf(pack, work) {
    const recordings = pack.manifest.recordings.filter((r) => r.sources?.some((s) => s.type === 'file'));
    const stems = recordings.filter((r) => r.role === 'stem');
    const used = stems.length ? stems : recordings.slice(0, 1);
    if (!used.length) throw new Error('no local audio');
    const inputs = [];
    for (const [i, rec] of used.entries()) {
        const source = rec.sources.find((s) => s.type === 'file');
        const file = path.join(work, `in${i}${path.extname(source.path)}`);
        await fs.writeFile(file, await pack.file(source.path));
        inputs.push('-i', file);
    }
    const out = path.join(work, 'mix.f32');
    const filter = used.length > 1 ? ['-filter_complex', `amix=inputs=${used.length}:duration=longest:normalize=0`] : [];
    await run('ffmpeg', ['-v', 'error', '-y', ...inputs, ...filter, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', out]);
    const raw = await fs.readFile(out);
    return { samples: new Float32Array(raw.buffer, raw.byteOffset, raw.length >> 2).slice(), ids: used.map((r) => r.id), recordings };
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];

async function measure(file) {
    const source = await fileSource(file);
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'autosync-eval-'));
    try {
        const pack = await openMpak(source);
        const bytes = pack.score;
        if (!bytes) throw new Error('no score in the pack');
        const { timeline, notes } = readScore(bytes);
        const { samples, recordings } = await mixOf(pack, work);
        const synced = recordings.find((r) => r.sync);
        const stored = synced && pack.sync(synced.id);
        const placed = stored && placeBarTimes(stored, timeline.bars);
        if (!placed || placed.anchorType !== 'bar') throw new Error('no bar mapping for this score');
        const truth = new Map(placed.points.filter((p) => !p.pos).map((p) => [`${p.bar}:${p.occurrence || 0}`, p.timeMs]));
        const started = Date.now();
        let result;
        let measured = [];
        try {
            result = autoAlign({ timeline, notes, samples, sampleRate: SAMPLE_RATE, inspect: (b) => { measured = b; } });
        } catch (e) {
            if (e.name !== 'AlignError') throw e;
            return { rejected: e.code, seconds: (Date.now() - started) / 1000 };
        }
        const errors = [];
        const signed = [];
        for (const p of result.points) {
            const t = truth.get(`${p.barIndex}:${p.occurrence}`);
            if (t === undefined) continue;
            errors.push(Math.abs(p.timeMs - t));
            signed.push(p.timeMs - t);
        }
        errors.sort((a, b) => a - b);
        signed.sort((a, b) => a - b);
        const doubted = new Set(result.doubtful.map((d) => d.id));
        const bad = result.points.filter((p) => Math.abs(p.timeMs - truth.get(`${p.barIndex}:${p.occurrence}`)) > 100);
        return {
            median: quantile(errors, 0.5), p95: quantile(errors, 0.95),
            within100: errors.filter((e) => e <= 100).length / errors.length,
            bias: quantile(signed, 0.5), compared: errors.length, bars: timeline.bars.length, mapped: truth.size,
            quality: result.quality, shift: result.shift, doubtful: doubted.size,
            bad: bad.length, badDoubted: bad.filter((p) => doubted.has(p.id)).length,
            seconds: (Date.now() - started) / 1000,
            // What autosync-fit.mjs learns the doubts from
            samples: measured.flatMap((b) => {
                const t = truth.get(`${b.barIndex}:${b.occurrence}`);
                return t === undefined ? [] : [{ error: b.timeMs - t, signals: b.signals }];
            }),
        };
    } finally {
        await source.close();
        await fs.rm(work, { recursive: true, force: true });
    }
}

const files = (await fs.readdir(folder)).filter((f) => f.endsWith('.mpak') && f.toLowerCase().includes(match))
    .sort().filter((_, i) => i % every === 0).slice(0, limit);
const results = [];
for (const name of files) {
    let r;
    try { r = await measure(path.join(folder, name)); } catch (e) { r = { error: e.message.split('\n')[0] }; }
    results.push({ name, ...r });
    const line = r.error ? `skipped: ${r.error}`
        : r.rejected ? `rejected (${r.rejected})`
            : `median ${Math.round(r.median)} ms, p95 ${Math.round(r.p95)} ms, ${(r.within100 * 100).toFixed(0)}% within 100, bias ${Math.round(r.bias)}, quality ${r.quality.toFixed(2)}, shift ${r.shift}, doubtful ${r.doubtful}, bad ${r.bad} (${r.badDoubted} flagged), ${r.compared}/${r.bars} bars`;
    console.log(`${name.replace(/\.mpak$/, '')}: ${line} [${(r.seconds || 0).toFixed(1)} s]`);
    if (jsonOut) await fs.writeFile(jsonOut, JSON.stringify(results, null, 1));
}
const done = results.filter((r) => r.median !== undefined);
if (done.length) {
    const sorted = (key) => done.map((r) => r[key]).sort((a, b) => a - b);
    console.log(`\n${done.length} mapped, ${results.filter((r) => r.rejected).length} rejected, ${results.filter((r) => r.error).length} skipped`);
    console.log(`median of medians ${Math.round(quantile(sorted('median'), 0.5))} ms; songs with median under 30 ms: ${done.filter((r) => r.median < 30).length}`);
    console.log(`songs meeting the bar (median under 30 ms and 95% within 100 ms): ${done.filter((r) => r.median < 30 && r.within100 >= 0.95).length}`);
    const total = (key) => done.reduce((sum, r) => sum + r[key], 0);
    console.log(`bars flagged ${total('doubtful')} of ${total('compared')}; off by over 100 ms ${total('bad')}, of which flagged ${total('badDoubted')}`);
}
