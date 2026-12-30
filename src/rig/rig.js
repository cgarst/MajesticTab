// rig.js
// The guitar rig (the native app on Linux): live guitar through amp captures and pedals. The audio runs in Rust
// (build/tauri/src-tauri/src/rig.rs); this is its screen and its settings, which stay on this device.

import { fretboardController } from '../fretboard/fretboardController.js';
import { getAudioSyncSession, getScoreContext } from '../audioSync/audioSyncController.js';
import { tickToScoreMs } from '../audioSync/scorePositions.js';
import { getAudioLatencyMs, isSynthPlaying } from '../gpProcessor/gpPlayer.js';
import { getTabStorageId } from '../utils/sessionOverrides.js';
import { safeId } from '../looseStorage.js';
import { SLOTS, classify, describeTrack, ranges } from './toneMap.js';

const STORE = 'majestictab_rig';
const $ = (id) => document.getElementById(id);
const invoke = (command, args) => window.__TAURI__.core.invoke(command, args);

// Open strings as MIDI numbers, lowest first
const TUNINGS = [
    { id: 'e', name: 'E standard', notes: [40, 45, 50, 55, 59, 64] },
    { id: 'eb', name: 'E flat standard', notes: [39, 44, 49, 54, 58, 63] },
    { id: 'd', name: 'D standard', notes: [38, 43, 48, 53, 57, 62] },
    { id: 'dropd', name: 'Drop D', notes: [38, 45, 50, 55, 59, 64] },
    { id: 'b7', name: '7 string, B standard', notes: [35, 40, 45, 50, 55, 59, 64] }
];

const knob = (key, label, min, max, step, value, unit = '') => ({ key, label, min, max, step, value, unit });
const mix = (value) => knob('mix', 'Mix', 0, 1, 0.01, value);
const feedback = knob('feedback', 'Feedback', 0, 0.9, 0.01, 0.35);
const time = (key, label) => knob(key, label, 20, 1500, 5, 375, 'ms');

// The pedals the engine has (rig/src/preset.rs), with the same knob names
const PEDALS = {
    compressor: { name: 'Compressor', knobs: [knob('threshold_db', 'Threshold', -60, 0, 1, -24, 'dB'), knob('ratio', 'Ratio', 1, 20, 0.5, 4), knob('attack_ms', 'Attack', 0.5, 100, 0.5, 10, 'ms'), knob('release_ms', 'Release', 10, 1000, 10, 100, 'ms'), knob('makeup_db', 'Make-up gain', 0, 24, 0.5, 0, 'dB')] },
    eq: { name: 'EQ', knobs: [knob('bass_db', 'Bass', -18, 18, 0.5, 0, 'dB'), knob('mid_db', 'Middle', -18, 18, 0.5, 0, 'dB'), knob('treble_db', 'Treble', -18, 18, 0.5, 0, 'dB')] },
    chorus: { name: 'Chorus', knobs: [knob('rate_hz', 'Rate', 0.1, 8, 0.1, 1.5, 'Hz'), knob('depth_ms', 'Depth', 0, 8, 0.1, 1, 'ms'), mix(0.5)] },
    flanger: { name: 'Flanger', knobs: [knob('rate_hz', 'Rate', 0.05, 5, 0.05, 0.25, 'Hz'), knob('depth_ms', 'Depth', 0, 2.9, 0.1, 2, 'ms'), knob('feedback', 'Feedback', -0.95, 0.95, 0.05, 0.5), mix(0.5)] },
    phaser: { name: 'Phaser', knobs: [knob('rate_hz', 'Rate', 0.05, 8, 0.05, 0.5, 'Hz'), knob('feedback', 'Feedback', 0, 0.9, 0.01, 0.5), mix(0.5)] },
    tremolo: { name: 'Tremolo', knobs: [knob('rate_hz', 'Rate', 0.5, 15, 0.1, 5, 'Hz'), knob('depth', 'Depth', 0, 1, 0.01, 0.5)] },
    delay: { name: 'Delay', knobs: [time('left_ms', 'Left time'), time('right_ms', 'Right time'), feedback, mix(0.25)] },
    tape_delay: { name: 'Tape delay', knobs: [time('time_ms', 'Time'), feedback, knob('drive', 'Drive', 0, 4, 0.1, 0.2), mix(0.25)] },
    ping_pong: { name: 'Ping-pong delay', after: true, knobs: [time('time_ms', 'Time'), feedback, mix(0.25)] },
    reverb: { name: 'Reverb', after: true, knobs: [knob('size', 'Size', 0, 1, 0.01, 0.5), knob('damping', 'Damping', 0, 1, 0.01, 0.5), mix(0.25)] }
};

const PRESET_KNOBS = [
    knob('input_db', 'Drive', -12, 24, 0.5, 0, 'dB'),
    knob('level_db', 'Level', -24, 12, 0.5, 0, 'dB'),
    knob('gate_db', 'Noise gate', -90, -30, 1, -60, 'dB')
];

function pedal(type) {
    return { type, on: true, ...Object.fromEntries(PEDALS[type].knobs.map((k) => [k.key, k.value])) };
}

function preset(name, post) {
    return { name, nam: '', gate_db: -60, input_db: 0, level_db: 0, pre: [], post };
}

function defaults() {
    return {
        presets: [preset('Clean', [pedal('reverb')]), preset('Rhythm', []), preset('Lead', [pedal('delay')])],
        active: 0,
        device: { input: '', output: '', channel: 0, buffer: 64 },
        calibration: { input_db: 0 },
        guitar: 'e',
        match: false,
        auto: false
    };
}

function load() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
        if (saved?.presets?.length) return { ...defaults(), ...saved };
    } catch { /* unreadable: start again */ }
    return defaults();
}

let settings = load();
let running = false;
let editing = null; // index of the preset being edited
let devices = { inputs: [], outputs: [] };
let semitones = 0;
let tuningNote = '';
let message = '';
let calibrating = false;
// The engine takes about this long to bring the next amp in, so a change is asked for early
const LEAD_MS = 120;
let tone = null; // { score, track, map, timeline } for the open tab
let followed = null; // the preset the tab last asked for: a manual switch holds until the tab's next change
let followTimer = 0;
let shownTone = '';
let applyTimer = 0;
let pollTimer = 0;

function save() {
    try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch { /* storage can be blocked */ }
}

function config() {
    const { presets, active, device, calibration } = settings;
    return { presets, active, device, calibration, transpose: semitones };
}

async function apply() {
    try {
        await invoke('rig_apply', { config: config() });
        running = true;
        message = '';
    } catch (error) {
        message = String(error);
    }
    sync();
    render();
}

/** Saves, and gives a running rig the change once the knob has stopped moving. */
function changed() {
    save();
    clearTimeout(applyTimer);
    if (running) applyTimer = setTimeout(apply, 200);
}

async function stop() {
    clearTimeout(applyTimer);
    await invoke('rig_stop');
    running = false;
    sync();
    render();
}

function select(index, byHand = true) {
    if (!settings.presets[index] || (!byHand && index === settings.active)) return;
    settings.active = index;
    if (byHand) save();
    if (running) invoke('rig_select', { preset: index });
    // While the tab switches, only the dot moves: redrawing would close an open list
    const rows = $('rigModalBody')?.querySelectorAll('.rig-preset');
    if (byHand || !rows?.length) render();
    else rows.forEach((row, i) => {
        row.toggleAttribute('aria-current', i === index);
        if (i === index) row.setAttribute('aria-current', 'true');
        row.querySelector('[data-select]')?.setAttribute('aria-pressed', String(i === index));
    });
}

// ---- Switching with the tab ------------------------------------------------

const mapKey = () => {
    const id = getTabStorageId(window.gpState?.currentFile);
    return id ? `majestictab_rig_map_${safeId(id)}` : null;
};

function corrections() {
    try { return JSON.parse(localStorage.getItem(mapKey()) || '{}'); } catch { return {}; }
}

function correct(next) {
    const key = mapKey();
    if (!key) return;
    try {
        if (Object.keys(next).length) localStorage.setItem(key, JSON.stringify(next));
        else localStorage.removeItem(key);
    } catch { /* storage can be blocked */ }
    followed = null;
}

/** The map for the guitar on screen, rebuilt when the tab or the track changes. Null for no tab, or for bass. */
function toneMap() {
    const score = fretboardController?.activeScore;
    if (!score || !fretboardController.isScoreAvailable) return null;
    const guitar = (t) => t && !t.isPercussion && t.staves?.some((s) => !s.isPercussion && (s.tuning?.length || 0) >= 6);
    const track = (fretboardController.visibleTracks || []).find(guitar) || score.tracks?.find(guitar);
    if (!track) return null;
    if (tone?.score !== score || tone.track !== track) {
        const timeline = getScoreContext()?.timeline;
        if (!timeline) return null;
        tone = { score, track, timeline, map: classify(describeTrack(score, track)) };
        followed = null;
    }
    return tone;
}

/** Switches to the preset the tab wants where playback is, or where the cursor was put. */
function followTab() {
    const current = toneMap();
    const api = window.gpApi;
    if (!current || !api) return;
    const recording = getAudioSyncSession()?.tickNow();
    const playing = recording != null || isSynthPlaying();
    const speed = Number(api.playbackSpeed) || 1;
    let ms = tickToScoreMs(current.timeline, recording ?? api.tickPosition);
    // The synth's position runs ahead of what is heard; a recording's is what is heard
    if (playing) ms += (LEAD_MS - (recording == null ? getAudioLatencyMs() : 0)) * speed;
    let bar = current.timeline.bars[0];
    for (const b of current.timeline.bars) {
        if (b.startMs > ms) break;
        bar = b;
    }
    if (!bar) return;
    const slot = corrections()[bar.barIndex + 1] ?? current.map[bar.barIndex]?.slot;
    if (slot === undefined || slot === followed) return;
    followed = slot;
    select(slot, false);
}

function switchingRows() {
    const current = toneMap();
    if (!current) return '<p class="rig-note">Open a guitar tab to see its parts.</p>';
    const fixed = corrections();
    return `${ranges(current.map, fixed).map((r) => `
      <label class="rig-field rig-range"><span class="rig-name">${r.from === r.to ? `Bar ${r.from}` : `Bars ${r.from} to ${r.to}`}
        <small>${esc([r.section, r.why].filter(Boolean).join(' · '))}</small></span>
        <select class="form-select" data-range="${r.from}.${r.to}">${SLOTS.map((name, i) => option(i, settings.presets[i]?.name || name, r.slot)).join('')}</select></label>`).join('')}
      ${Object.keys(fixed).length ? '<div class="rig-row"><button type="button" class="rig-action" data-reset-map>Reset to automatic</button></div>' : ''}`;
}

/** The open strings of the tab's first shown guitar, lowest first. */
function tabTuning() {
    const score = fretboardController?.activeScore;
    if (!score || !fretboardController.isScoreAvailable) return null;
    const tracks = [...(fretboardController.visibleTracks || []), ...(score.tracks || [])];
    for (const track of tracks) {
        const staff = track?.staves?.find((s) => !s.isPercussion);
        const notes = staff?.stringTuning?.tunings?.length ? staff.stringTuning.tunings : staff?.tuning;
        if (notes?.length >= 6) return [...notes].reverse();
    }
    return null;
}

async function followTuning() {
    const tab = settings.match ? tabTuning() : null;
    let shift = 0;
    let note = settings.match ? 'Open a guitar tab' : '';
    if (tab) {
        const guitar = TUNINGS.find((t) => t.id === settings.guitar) || TUNINGS[0];
        const fit = await invoke('rig_fit', { guitar: guitar.notes, tab });
        shift = fit.semitones;
        const signed = (n) => `${n > 0 ? 'up' : 'down'} ${Math.abs(n)}`;
        note = shift ? `Shifted ${signed(shift)}` : 'No shift needed';
        for (const [string, by] of fit.retune) note += ` · retune string ${string} ${signed(by)}`;
    }
    const moved = shift !== semitones;
    semitones = shift;
    if (moved && running) await invoke('rig_transpose', { semitones });
    if (note !== tuningNote) {
        tuningNote = note;
        const el = $('rigTuningNote');
        if (el) el.textContent = note;
    }
}

/** Keeps the tuning in step with the tab while the rig is on or on screen. */
function sync() {
    const open = $('rigModal') && $('rigModal').style.display !== 'none';
    $('rigToggleBtn')?.classList.toggle('rig-on', running);
    const label = $('rigStatusLabel');
    if (label) label.textContent = running ? `On · ${settings.presets[settings.active]?.name || ''}` : 'Play through amp captures';
    if ((running || open) && !pollTimer) {
        pollTimer = setInterval(sync, 1000);
    } else if (!running && !open && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = 0;
    }
    if (running || open) followTuning().catch(() => {});
    if (running && settings.auto && !followTimer) {
        followed = null;
        followTimer = setInterval(followTab, 30);
    } else if ((!running || !settings.auto) && followTimer) {
        clearInterval(followTimer);
        followTimer = 0;
    }
    // The list of parts follows the open tab
    if (open && settings.auto && editing === null) {
        const current = toneMap();
        const shownNow = current ? `${mapKey()}:${current.track.index}` : '';
        if (shownNow !== shownTone) {
            shownTone = shownNow;
            render();
        }
    }
}

// ---- Screen ----------------------------------------------------------------

const esc = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const option = (value, label, chosen) => `<option value="${esc(value)}" ${String(value) === String(chosen) ? 'selected' : ''}>${esc(label)}</option>`;
const shown = (k, v) => `${Math.round(v * 100) / 100}${k.unit ? ` ${k.unit}` : ''}`;

function slider(k, value, path) {
    return `<label class="rig-knob"><span>${esc(k.label)}</span>
      <input type="range" class="form-range" data-knob="${path}" data-key="${k.key}" min="${k.min}" max="${k.max}" step="${k.step}" value="${value}">
      <output>${shown(k, value)}</output></label>`;
}

function pedalRows(list, where) {
    const p = settings.presets[editing];
    const add = Object.entries(PEDALS).filter(([, d]) => where === 'post' || !d.after);
    return `${p[where].map((item, i) => `
      <div class="rig-pedal">
        <div class="rig-row">
          <span class="form-check form-switch rig-switch"><input class="form-check-input" type="checkbox" role="switch" data-on="${where}.${i}" aria-label="${esc(PEDALS[item.type].name)} on" ${item.on ? 'checked' : ''}></span>
          <span class="rig-name">${esc(PEDALS[item.type].name)}</span>
          <button type="button" class="rig-action" data-reset="${where}.${i}" aria-label="Reset ${esc(PEDALS[item.type].name)} to default">Reset</button>
          <button type="button" class="rig-action" data-move="${where}.${i}.-1" aria-label="Move up" ${i ? '' : 'disabled'}><i class="bi-arrow-up" aria-hidden="true"></i></button>
          <button type="button" class="rig-action" data-move="${where}.${i}.1" aria-label="Move down" ${i < p[where].length - 1 ? '' : 'disabled'}><i class="bi-arrow-down" aria-hidden="true"></i></button>
          <button type="button" class="rig-action" data-remove="${where}.${i}" aria-label="Remove"><i class="bi-x-lg" aria-hidden="true"></i></button>
        </div>
        ${item.on ? PEDALS[item.type].knobs.map((k) => slider(k, item[k.key] ?? k.value, `${where}.${i}`)).join('') : ''}
      </div>`).join('')}
      <select class="form-select rig-add" data-add="${where}" aria-label="Add a pedal ${where === 'pre' ? 'before' : 'after'} the amp">
        <option value="">Add a pedal</option>${add.map(([id, d]) => option(id, d.name)).join('')}
      </select>`;
}

function editView() {
    const p = settings.presets[editing];
    return `
      <div class="rig-row"><button type="button" class="rig-action" data-back><i class="bi-chevron-left" aria-hidden="true"></i> ${esc(p.name)}</button></div>
      <div class="rig-row">
        <span class="rig-name">Amp capture<small>${esc(p.nam ? p.nam.replace(/\.nam$/, '') : 'None: the guitar goes straight to the pedals')}</small></span>
        <button type="button" class="rig-action" data-pick>Choose file</button>
        ${p.nam ? '<button type="button" class="rig-action" data-no-amp>Remove</button>' : ''}
      </div>
      ${PRESET_KNOBS.map((k) => slider(k, p[k.key] ?? k.value, 'preset')).join('')}
      <h3 class="rig-heading">Before the amp</h3>${pedalRows(p.pre, 'pre')}
      <h3 class="rig-heading">After the amp</h3>${pedalRows(p.post, 'post')}`;
}

function mainView() {
    const d = settings.device;
    const inputChoices = devices.inputs.map((x) => option(x.id, x.name, d.input)).join('');
    const outputChoices = devices.outputs.map((x) => option(x.id, x.name, d.output)).join('');
    return `
      <div class="rig-presets">${settings.presets.map((p, i) => `
        <div class="rig-row rig-preset" ${i === settings.active ? 'aria-current="true"' : ''}>
          <button type="button" class="rig-select" data-select="${i}" aria-pressed="${i === settings.active}">
            <span class="rig-name">${esc(p.name)}<small>${esc(p.nam ? p.nam.replace(/\.nam$/, '') : 'No amp capture')}</small></span>
          </button>
          <button type="button" class="rig-action" data-edit="${i}">Edit</button>
        </div>`).join('')}
      </div>
      <p class="rig-note">Alt 1, 2 and 3 switch while you play.</p>
      <h3 class="rig-heading">Switching</h3>
      <label class="rig-field"><span>Switch presets with the tab</span>
        <span class="form-check form-switch rig-switch"><input class="form-check-input" type="checkbox" role="switch" data-auto ${settings.auto ? 'checked' : ''}></span></label>
      ${settings.auto ? switchingRows() : ''}
      <h3 class="rig-heading">Tuning</h3>
      <label class="rig-field"><span>Match the tab's tuning</span>
        <span class="form-check form-switch rig-switch"><input class="form-check-input" type="checkbox" role="switch" data-match ${settings.match ? 'checked' : ''}></span></label>
      ${settings.match ? `<label class="rig-field"><span>Your guitar</span><select class="form-select" data-guitar>${TUNINGS.map((t) => option(t.id, t.name, settings.guitar)).join('')}</select></label>
      <p class="rig-note" id="rigTuningNote">${esc(tuningNote)}</p>` : ''}
      <h3 class="rig-heading">Sound card</h3>
      <label class="rig-field"><span>Input</span><select class="form-select" data-device="input"><option value="">Choose your guitar's input</option>${inputChoices}</select></label>
      <label class="rig-field"><span>Output</span><select class="form-select" data-device="output"><option value="">System default</option>${outputChoices}</select></label>
      <label class="rig-field"><span>Buffer</span><select class="form-select" data-device="buffer">${[64, 128, 256].map((n) => option(n, `${n} samples`, d.buffer)).join('')}</select></label>
      <label class="rig-field"><span>Input gain</span><input type="number" class="form-control" data-gain min="-36" max="36" step="1" value="${settings.calibration.input_db}" aria-label="Input gain in dB"></label>
      <div class="rig-row"><span class="rig-name"><small>${calibrating ? 'Strum as hard as you ever play. The output is off for 10 seconds.' : 'Sets the input gain from how hard you strum.'}</small></span>
        <button type="button" class="rig-action" data-calibrate ${running && !calibrating ? '' : 'disabled'}>${calibrating ? 'Listening' : 'Calibrate'}</button></div>`;
}

function render() {
    const body = $('rigModalBody');
    if (!body || $('rigModal').style.display === 'none') return;
    const focused = document.activeElement?.closest?.('#rigModalBody') ? document.activeElement.outerHTML.match(/data-[a-z-]+(="[^"]*")?/)?.[0] : null;
    body.innerHTML = `
      ${message ? `<p class="rig-note rig-error" role="alert">${esc(message)}</p>` : ''}
      ${editing === null ? mainView() : editView()}
      <div class="rig-foot"><button type="button" class="btn btn-sm btn-theme-primary px-4" data-power>${running ? 'Stop' : 'Start'}</button></div>`;
    if (focused) body.querySelector(`[${focused}]`)?.focus();
}

function pedalAt(path) {
    const [where, index] = path.split('.');
    return { list: settings.presets[editing][where], index: Number(index) };
}

async function calibrate() {
    calibrating = true;
    message = '';
    render();
    try {
        const level = await invoke('rig_measure');
        if (level.clipped) message = 'The input clipped. Turn your interface\'s gain down, switch it from instrument to line, or turn your guitar down.';
        else if (level.gain_db === null) message = 'Nothing was heard. Check the input.';
        else {
            settings.calibration = { input_db: level.gain_db };
            changed();
        }
    } catch (error) {
        message = String(error);
    }
    calibrating = false;
    render();
}

function onClick(e) {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    if ('power' in d) { if (running) stop(); else apply(); }
    else if (d.select !== undefined) select(Number(d.select));
    else if (d.edit !== undefined) { editing = Number(d.edit); select(editing); }
    else if ('resetMap' in d) { correct({}); render(); }
    else if ('back' in d) { editing = null; render(); }
    else if ('pick' in d) {
        const p = settings.presets[editing];
        invoke('rig_pick_capture').then((name) => {
            if (!name) return;
            p.nam = name;
            changed();
            render();
        }).catch((error) => { message = String(error); render(); });
    } else if ('noAmp' in d) { settings.presets[editing].nam = ''; changed(); render(); }
    else if (d.reset) {
        // The knobs only: a pedal switched off stays off
        const { list, index } = pedalAt(d.reset);
        list[index] = { ...pedal(list[index].type), on: list[index].on };
        changed();
        render();
    } else if (d.remove) { const { list, index } = pedalAt(d.remove); list.splice(index, 1); changed(); render(); }
    else if (d.move) {
        const [where, index, by] = d.move.split('.');
        const list = settings.presets[editing][where];
        const to = Number(index) + Number(by);
        [list[Number(index)], list[to]] = [list[to], list[Number(index)]];
        changed();
        render();
    } else if ('calibrate' in d) calibrate();
}

function onInput(e) {
    const el = e.target;
    if (!el.dataset.knob) return;
    const path = el.dataset.knob;
    const key = el.dataset.key;
    const target = path === 'preset' ? settings.presets[editing] : (() => { const { list, index } = pedalAt(path); return list[index]; })();
    target[key] = Number(el.value);
    const k = (path === 'preset' ? PRESET_KNOBS : PEDALS[target.type].knobs).find((x) => x.key === key);
    el.nextElementSibling.textContent = shown(k, target[key]);
    changed();
}

function onChange(e) {
    const el = e.target;
    const d = el.dataset;
    if (d.knob) return;
    if (d.on) { const { list, index } = pedalAt(d.on); list[index].on = el.checked; }
    else if (d.add) { if (!el.value) return; settings.presets[editing][d.add].push(pedal(el.value)); }
    else if ('match' in d) { settings.match = el.checked; tuningNote = ''; }
    else if ('auto' in d) settings.auto = el.checked;
    else if (d.range) {
        const [from, to] = d.range.split('.').map(Number);
        const next = corrections();
        for (let bar = from; bar <= to; bar++) next[bar] = Number(el.value);
        correct(next);
        render();
        return;
    }
    else if ('guitar' in d) settings.guitar = el.value;
    else if (d.device) settings.device = { ...settings.device, [d.device]: d.device === 'buffer' ? Number(el.value) : el.value };
    else if ('gain' in d) settings.calibration = { input_db: Math.max(-36, Math.min(36, Number(el.value) || 0)) };
    else return;
    changed();
    render();
    sync();
}

export async function openRigModal() {
    const modal = $('rigModal');
    if (!modal) return;
    modal.style.display = 'flex';
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('modal-open');
    editing = null;
    render();
    sync();
    try {
        devices = await invoke('rig_devices');
    } catch (error) {
        message = String(error);
    }
    render();
}

export function closeRigModal() {
    const modal = $('rigModal');
    if (!modal || modal.style.display === 'none') return;
    modal.style.display = 'none';
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('modal-open');
    sync();
}

/** The commands exist only where the rig does: the native app on Linux. */
export async function rigAvailable() {
    if (!window.__TAURI__?.core) return false;
    try {
        running = (await invoke('rig_status')).running;
        return true;
    } catch {
        return false;
    }
}

export async function initRig() {
    if (!await rigAvailable()) return;
    const row = $('rigPill');
    if (!row) return;
    row.style.display = '';
    $('rigToggleBtn').addEventListener('click', openRigModal);
    $('rigModalCloseBtn').addEventListener('click', closeRigModal);
    const modal = $('rigModal');
    modal.addEventListener('click', (e) => { if (e.target === modal && !modal.classList.contains('tool-embedded')) closeRigModal(); });
    const body = $('rigModalBody');
    body.addEventListener('click', onClick);
    body.addEventListener('input', onInput);
    body.addEventListener('change', onChange);
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal.style.display !== 'none' && !modal.classList.contains('tool-embedded')) closeRigModal();
        // Switching while playing, with the tab on screen
        const n = /^Digit([1-3])$/.exec(e.code)?.[1];
        if (running && n && e.altKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            select(Number(n) - 1);
            sync();
        }
    });
    sync();
}
