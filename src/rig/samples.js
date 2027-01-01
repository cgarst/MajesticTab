// samples.js
// The sample rigs that come with NAM Rig. Their captures and cabinet responses (samples/) are from the library folder
// of nam-wasm by TONE3000, https://github.com/tone-3000/nam-wasm, MIT License (samples/LICENSE). Taken: seven amp
// captures and three cabinet responses, renamed to describe their sound. Left out: the engine, the other impulse
// responses, the input clips and the legacy test capture.

const FOLDER = new URL('./samples/', import.meta.url);

const BRITISH = 'British cabinet.wav';
const MODERN = 'Modern cabinet.wav';
const BASS = 'Bass cabinet.wav';

// Each preset: name, capture, cabinet, then what differs from a plain one. level_db brings every preset to about
// -18 LUFS (the leads 2 dB over it), measured through the engine with dry guitar and bass recordings: the captures' own loudness figures leave
// them far apart. Measure again when a capture, cabinet, drive or pedal here changes.
const RIGS = [
    ['sample-rock', 'Rock', [
        ['Clean', 'American clean.nam', BRITISH, { post: ['reverb'] }],
        ['Rhythm', 'British crunch.nam', BRITISH, { level_db: 1 }],
        ['Lead', 'British crunch.nam', BRITISH, { input_db: 8, level_db: 1.5, post: ['delay'] }]]],
    ['sample-modern', 'Modern', [
        ['Clean', 'Solid-state clean.nam', MODERN, { input_db: 6, level_db: 10.5, pre: ['chorus'], post: ['reverb'] }],
        ['Rhythm', 'Modern high gain.nam', MODERN, { gate_db: -55, level_db: -2 }],
        ['Lead', 'Modern high gain.nam', MODERN, { gate_db: -55, level_db: -0.5, post: ['delay'] }]]],
    ['sample-vintage', 'Vintage', [
        ['Clean', 'British chime.nam', BRITISH, { input_db: -6, level_db: -3.5, post: ['reverb'] }],
        ['Rhythm', 'British chime.nam', BRITISH, { input_db: 3, level_db: -7.5 }],
        ['Lead', 'Boutique overdrive.nam', BRITISH, { level_db: 4, post: ['delay'] }]]],
    ['sample-bass', 'Bass', [
        ['Clean', 'Bass amp.nam', BASS, { level_db: 6.5, pre: ['compressor'] }],
        ['Rhythm', 'Bass amp.nam', BASS, { input_db: 6, pre: ['compressor'] }],
        ['Lead', 'Bass amp.nam', BASS, { input_db: 12, level_db: -3.5, pre: ['eq'] }]]],
];

export const SAMPLE_IDS = RIGS.map(([id]) => id);

/**
 * The sample rigs with these ids, with their files kept on this device.
 * @param keep   (file name, bytes) -> Promise of the name it has here
 * @param pedal  type -> a pedal with its knobs at rest
 */
export async function sampleRigs(ids, keep, pedal) {
    const names = new Map();
    const file = async (name) => {
        if (!names.has(name)) {
            const response = await fetch(new URL(encodeURIComponent(name), FOLDER));
            if (!response.ok) throw new Error(`the sample ${name} is missing`);
            names.set(name, await keep(name, new Uint8Array(await response.arrayBuffer())));
        }
        return names.get(name);
    };
    const rigs = [];
    for (const [id, name, list] of RIGS.filter(([id]) => ids.includes(id))) {
        const presets = [];
        for (const [title, nam, cab, { gate_db = -60, input_db = 0, level_db = 0, pre = [], post = [] } = {}] of list) {
            presets.push({ name: title, nam: await file(nam), cab: await file(cab), gate_db, input_db, level_db,
                pre: pre.map(pedal), post: post.map(pedal) });
        }
        rigs.push({ id, name, presets });
    }
    return rigs;
}
