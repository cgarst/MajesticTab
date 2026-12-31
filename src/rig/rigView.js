// rigView.js
// The guitar rig's markup: the preset cards, the board (amp head, pedals, cable), the song's parts and the audio device.
// Strings only; rig.js holds the state and answers the events.

import { PEDALS, PRESET_KNOBS } from './pedals.js';
import { AMP_HEIGHT, boardLayout } from './boardLayout.js';
import { SLOTS } from './toneMap.js';

export const esc = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const option = (value, label, chosen) => `<option value="${esc(value)}" ${String(value) === String(chosen) ? 'selected' : ''}>${esc(label)}</option>`;
export const shown = (k, v) => `${Math.round(v * 100) / 100}${k.unit ? ` ${k.unit}` : ''}`;
/** The dial's angle for a value: 270 degrees of travel. */
export const turn = (k, v) => `${-135 + 270 * (v - k.min) / (k.max - k.min)}deg`;
const capture = (p) => (p.nam ? p.nam.replace(/\.nam$/, '') : 'No amp capture');

function knobHtml(k, value, path) {
    return `<div class="rig-knob">
      <input type="range" data-knob="${path}" data-key="${k.key}" data-f="${path}.${k.key}" min="${k.min}" max="${k.max}" step="${k.step}" value="${value}" aria-label="${esc(k.label)}" aria-valuetext="${esc(shown(k, value))}">
      <span class="rig-dial" style="--turn:${turn(k, value)}" aria-hidden="true"></span>
      <b aria-hidden="true">${esc(k.label)}</b><output aria-hidden="true">${esc(shown(k, value))}</output></div>`;
}

const place = (at) => `left:${at.x}px;top:${at.y}px;width:${at.w}px;${at.h ? `height:${at.h}px` : ''}`;

function pedalHtml(item, at, where, i, count, column, open) {
    const def = PEDALS[item.type];
    const path = `${where}.${i}`;
    const name = esc(def.name);
    const knobs = def.knobs.map((k) => knobHtml(k, item[k.key] ?? k.value, path)).join('');
    const stomp = `<button type="button" class="rig-stomp" data-stomp="${path}" data-f="stomp.${path}" aria-pressed="${item.on}" aria-label="${name} on"><span></span></button>`;
    const led = '<span class="rig-led" aria-hidden="true"></span>';
    const button = (data, label, content, disabled = false) => `<button type="button" class="rig-tool" data-${data} data-f="${data}" aria-label="${label}" ${disabled ? 'disabled' : ''}>${content}</button>`;
    const move = (by, label, content) => button(`move="${path}.${by}"`, `Move ${name} ${label}`, content, by < 0 ? i === 0 : i === count - 1);
    const cls = `rig-pedal rig-pedal--${item.type}${item.on ? '' : ' is-off'}${column ? ' rig-pedal--strip' : ''}`;
    if (column) {
        return `<div class="${cls}" style="${place(at)}" role="group" aria-label="${name}">
          <div class="rig-strip">
            <button type="button" class="rig-strip-name" data-open="${path}" data-f="open.${path}" aria-expanded="${open}"><span>${name}</span><small>${open ? 'Hide knobs' : 'Show knobs'}</small></button>
            ${led}${stomp}
          </div>
          ${open ? `<div class="rig-knobs">${knobs}</div>
          <div class="rig-tools">${move(-1, 'earlier', 'Earlier')}${move(1, 'later', 'Later')}${button(`reset="${path}"`, `Reset ${name}`, 'Reset')}${button(`remove="${path}"`, `Remove ${name}`, 'Remove')}</div>` : ''}
        </div>`;
    }
    const icon = (n) => `<i class="bi-${n}" aria-hidden="true"></i>`;
    return `<div class="${cls}" style="${place(at)}" role="group" aria-label="${name}">
      <div class="rig-tools">${move(-1, 'earlier', icon('chevron-left'))}${button(`reset="${path}"`, `Reset ${name}`, icon('arrow-counterclockwise'))}${button(`remove="${path}"`, `Remove ${name}`, icon('x-lg'))}${move(1, 'later', icon('chevron-right'))}</div>
      <div class="rig-knobs">${knobs}</div>
      ${led}
      <h3>${name}</h3>
      ${stomp}
    </div>`;
}

/** The amp's plate, and the cabinet's where it is separate or may be. `cabKind` is what the capture says of itself. */
function platesHtml(preset, cabKind) {
    const plate = (data, id, title, note, remove, label) => `<div class="rig-amp-slot">
          <button type="button" class="rig-amp-plate" ${data} data-f="${id}" title="${esc(title)}"><span>${esc(title)}</span><small>${note}</small></button>
          ${remove ? `<button type="button" class="rig-amp-remove" ${remove} data-f="${id}remove" aria-label="${label}"><i class="bi-x-lg" aria-hidden="true"></i></button>` : ''}
        </div>`;
    const whole = cabKind === 'included' && !preset.cab;
    const amp = plate('data-pick', 'pick', capture(preset),
        !preset.nam ? 'Choose amp capture' : whole ? 'Amp and cabinet' : cabKind === 'included' ? 'Already has a cabinet' : 'Amp capture',
        preset.nam ? 'data-no-amp' : '', 'Remove amp capture');
    if (whole) return amp;
    return amp + plate('data-pick-cab', 'pickcab', preset.cab ? preset.cab.replace(/\.wav$/i, '') : 'No cabinet',
        preset.cab ? 'Cabinet' : cabKind === 'none' ? 'This amp needs one' : 'Choose cabinet',
        preset.cab ? 'data-no-cab' : '', 'Remove cabinet');
}

function ampHtml(preset, at, running, cabKind) {
    return `<section class="rig-amp" style="left:${at.x}px;top:${at.y}px;width:${at.w}px;height:${AMP_HEIGHT}px" aria-label="Amp head">
      <div class="rig-amp-handle" aria-hidden="true"></div>
      <div class="rig-amp-body">
        <div class="rig-amp-grille">
          ${platesHtml(preset, cabKind)}
        </div>
        <div class="rig-amp-face">
          ${PRESET_KNOBS.map((k) => knobHtml(k, preset[k.key] ?? k.value, 'preset')).join('')}
          <span class="rig-amp-lamp${running ? ' is-on' : ''}" aria-hidden="true"></span>
        </div>
      </div>
    </section>`;
}

function cardHtml(p, i, active) {
    const chip = (x) => `<i class="rig-pedal--${x.type}${x.on ? '' : ' is-off'}"></i>`;
    return `<button type="button" class="rig-card" data-select="${i}" data-f="select.${i}" aria-pressed="${i === active}" title="${esc(capture(p))} (Alt ${i + 1})">
      <span class="rig-card-name">${esc(p.name)}</span>
      <span class="rig-chain" aria-hidden="true">${p.pre.map(chip).join('')}<i class="rig-chain-amp"></i>${p.post.map(chip).join('')}</span>
    </button>`;
}

/** A menu button and, while it is the one open, its menu. */
const menuWrap = (name, menu, button, content, cls = '') => `<div class="rig-menu-wrap">
      <button type="button" class="btn btn-sm btn-theme-outline${button.cls || ''}" data-menu="${name}" data-f="menu.${name}" aria-expanded="${menu === name}"${button.label ? ` aria-label="${button.label}"` : ''}>${button.html}</button>
      ${menu === name ? `<div class="rig-menu${cls}">${content}</div>` : ''}
    </div>`;

/** The actions seldom wanted, behind a three-dots button: groups of items, a gap between them. */
const moreHtml = (name, menu, label, groups) => menuWrap(name, menu, { html: '<i class="bi-three-dots" aria-hidden="true"></i>', label, cls: ' rig-more' },
    groups.map((items) => `<div>${items.join('')}</div>`).join(''), ' is-list');

function menuHtml(state) {
    const column = (where, title) => `<div role="group" aria-label="${title}"><b>${title}</b>${Object.entries(PEDALS)
        .filter(([, d]) => where === 'post' || !d.after)
        .map(([id, d]) => `<button type="button" data-add="${where}.${id}" data-f="add.${where}.${id}"><i class="rig-pedal--${id}" aria-hidden="true"></i>${esc(d.name)}</button>`).join('')}</div>`;
    return menuWrap('add', state.menu, { html: 'Add pedal' }, column('pre', 'Before the amp') + column('post', 'After the amp'));
}

/** The knobs open in the vertical chain, as the layout wants them. */
const openAt = (path) => (path ? [path.split('.')[0], Number(path.split('.')[1])] : null);

function rigPicker({ settings, menu, naming, deleting, song, edited }) {
    const button = (data, label, extra = 'btn-theme-outline', disabled = false) => `<button type="button" class="btn btn-sm ${extra}" data-rig-${data} data-f="rig${data}" ${disabled ? 'disabled' : ''}>${label}</button>`;
    const item = (data, label, extra = '', disabled = false) => `<button type="button"${extra ? ` class="${extra}"` : ''} data-rig-${data} data-f="rig${data}" ${disabled ? 'disabled' : ''}>${label}</button>`;
    const files = [item('import', 'Import rig'), item('export', 'Export rig')];
    // Heard at once, kept only on Save: offered when there is something to keep
    const keep = edited ? `${button('keep', 'Save')}${button('revert', 'Reset')}` : '';
    const mark = `rig-edited${edited ? ' setting-changed' : ''}`;
    if (naming !== null) {
        return `<div class="rig-picker"><label for="rigName">Rig name</label>
          <input type="text" class="form-control" id="rigName" data-rig-name data-f="rigname" maxlength="60" value="${esc(naming)}">
          ${button('save', 'Save')}${button('cancel', 'Cancel')}</div>`;
    }
    if (song.inForce) {
        return `<div class="rig-picker"><p class="rig-note"><span class="${mark}">${esc(song.name)}, ${song.inForce === 'saved' ? 'saved with this song. Changes here stay with the song.' : 'which came with this song.'}</span></p>
          ${moreHtml('rig', menu, 'More rig actions', [files])}${keep}</div>`;
    }
    return `<div class="rig-picker"><label for="rigChoice" class="visually-hidden">Rig</label>
      <select class="form-select" id="rigChoice" data-rig data-f="rig">${settings.rigs.map((r, i) => option(i, r.name, settings.rig)).join('')}</select>
      ${moreHtml('rig', menu, 'More rig actions', [
          [item('new', 'New rig'), item('copy', 'Duplicate'), item('rename', 'Rename')],
          files,
          [item('samples', 'Add sample rigs')],
          [item('delete', deleting ? 'Delete this rig?' : 'Delete', deleting ? 'is-confirming' : '', settings.rigs.length < 2)],
      ])}${keep}</div>`;
}

function presetsView({ settings, running, menu, picking, open, width, coarse, naming, deleting, song, edited, cabKind }) {
    const p = settings.presets[settings.active];
    const counts = (list) => list.map((x) => PEDALS[x.type].knobs.length);
    const layout = boardLayout({ width, pre: counts(p.pre), post: counts(p.post), open: openAt(open), coarse });
    const column = layout.kind === 'column';
    const pedals = (where) => p[where].map((item, i) => pedalHtml(item, layout[where][i], where, i, p[where].length, column, open === `${where}.${i}`)).join('');
    const jack = (at, text) => `<span class="rig-jack${at.centred ? ' is-centred' : ''}" style="left:${at.x}px;top:${at.y}px">${text}</span>`;
    // Beside the amp on a wide board, where there is room; else under the chain
    const actions = `<div class="rig-foot${layout.kind === 'row' ? ' is-beside' : ''}">${menuHtml({ menu })}
        ${moreHtml('preset', menu, 'More preset actions', [[
            '<button type="button" data-preset-import data-f="presetimport">Import preset</button>',
            '<button type="button" data-preset-export data-f="presetexport">Export preset</button>',
        ]])}</div>`;
    return `
      ${picking ? chooseHtml(picking, p) : ''}
      <div class="rig-stage">${layout.kind === 'row' ? actions : ''}
      <div class="rig-scroll"><div class="rig-board" style="width:${layout.width}px;height:${layout.height}px">
        <svg width="${layout.width}" height="${layout.height}" aria-hidden="true"><path d="${layout.wire}"/></svg>
        ${jack(layout.jacks.in, 'Guitar')}
        ${pedals('pre')}
        ${ampHtml(p, layout.amp, running, cabKind)}
        ${pedals('post')}
        ${jack(layout.jacks.out, 'Output')}
      </div></div>
      </div>${layout.kind === 'row' ? '' : actions}`;
}

/** The sounds of an imported file, one row each. */
function chooseHtml({ sounds }, preset) {
    const rows = sounds.map(({ rig, tone }, i) => `<button type="button" class="rig-choice" data-take="${i}" data-f="take.${i}"><b>${esc(tone.name || tone.role || `Preset ${i + 1}`)}</b>
      <small>${esc([rig, tone.role].filter(Boolean).join(' · '))}</small></button>`).join('');
    return `<div class="rig-choose" role="group" aria-label="Presets in the file"><p class="rig-note">Choose the preset to put in place of ${esc(preset.name)}.</p>
      ${rows}<div class="rig-actions"><button type="button" class="btn btn-sm btn-theme-outline" data-take-cancel data-f="takecancel">Cancel</button></div></div>`;
}

const switchHtml = (data, label, on) => `<label class="rig-row"><span>${label}</span>
  <span class="form-check form-switch rig-switch"><input class="form-check-input" type="checkbox" role="switch" data-${data} data-f="${data}" ${on ? 'checked' : ''}></span></label>`;

/** The rig this tab plays through, and whether the song keeps one. */
function songRigHtml({ settings, song }) {
    const button = (data, label, extra = '') => `<button type="button" class="btn btn-sm btn-theme-outline" ${data} data-f="${esc(data)}" ${extra}>${esc(label)}</button>`;
    if (!song.open) return '<p class="rig-note">Open a tab to choose its rig.</p>';
    if (song.inForce === 'saved') {
        return `<p class="rig-note">${esc(song.name)} is saved with this song, and goes with it when you export a pack.</p>
          <div class="rig-actions">${button('data-song-rig="save"', `Replace with ${song.mine}`)}${button('data-song-rig="remove"', 'Remove from song')}</div>`;
    }
    const choices = [['', `Current rig (${song.mine})`], ...(song.offered ? [['song', `${song.offered}, from this song`]] : []), ...settings.rigs.map((r) => [r.id, r.name])];
    return `<label class="rig-row"><span>Rig for this song <small>Remembered on this device</small></span>
        <select class="form-select" data-song-pick data-f="songpick">${choices.map(([id, label]) => option(id, label, song.pick)).join('')}</select></label>
      <div class="rig-actions">${button('data-song-rig="save"', 'Save to song', song.canSave ? '' : 'disabled')}</div>
      <p class="rig-note">${song.canSave ? 'Saving keeps a copy of the rig with the song, so it goes into an exported pack.' : 'Save this song to your library to keep a rig with it.'}</p>`;
}

/** `parts` is null with no guitar tab open, else `{ ranges, fixed }`. */
function songView({ settings, parts, width, song }) {
    const name = (slot) => settings.presets[slot]?.name || SLOTS[slot];
    const title = (r) => r.section || (r.from === r.to ? `Bar ${r.from}` : `Bars ${r.from} to ${r.to}`);
    const detail = (r) => [r.section && (r.from === r.to ? `Bar ${r.from}` : `Bars ${r.from} to ${r.to}`), r.why].filter(Boolean).join(' · ');
    let list = '';
    if (settings.auto && !parts) list = '<p class="rig-note">Open a guitar tab to see its parts.</p>';
    else if (settings.auto) {
        const bars = parts.ranges[parts.ranges.length - 1]?.to || 1;
        const stretches = parts.ranges.reduce((all, r) => {
            const last = all[all.length - 1];
            if (last?.slot === r.slot) last.to = r.to; else all.push({ ...r });
            return all;
        }, []);
        // A short stretch has no room for words: its tooltip says them
        const block = (r) => {
            const span = r.to - r.from + 1;
            const words = span / bars >= 0.07 ? `<b>${esc(name(r.slot))}</b><small>${esc(title(r))}</small>` : '';
            return `<span style="flex:${span} 1 0" title="${esc(`${name(r.slot)}: bars ${r.from} to ${r.to}`)}">${words}</span>`;
        };
        list = `<p class="rig-note">${parts.guitars > 1 ? `The main part, from all ${parts.guitars} guitars` : "The tab's guitar part"}</p>
          ${width >= 600 ? `<div class="rig-timeline" aria-hidden="true">${stretches.map(block).join('')}</div>` : ''}
          ${parts.ranges.map((r) => `<div class="rig-row"><span>${esc(title(r))} <small>${esc(detail(r))}</small></span>
            <span class="rig-segs" role="group" aria-label="Preset for ${esc(title(r))}">${SLOTS.map((_, i) => `<button type="button" class="rig-seg" data-part="${r.from}.${r.to}.${i}" data-f="part.${r.from}.${i}" aria-pressed="${r.slot === i}">${esc(name(i))}</button>`).join('')}</span></div>`).join('')}
          ${parts.fixed ? '<div><button type="button" class="btn btn-sm btn-theme-outline" data-reset-map data-f="resetmap">Reset to automatic</button></div>' : ''}`;
    }
    return `<div class="rig-list">
      ${songRigHtml({ settings, song })}
      ${switchHtml('auto', 'Switch presets with the tab', settings.auto)}
      ${list}
    </div>`;
}

/** An ASIO device's id starts like this; its driver serves the input and the output together. */
export const isAsio = (id) => String(id || '').startsWith('asio:');

/** 'asio' or '' (the system's own): what the chosen devices are on, else what was picked. ASIO until then, where a
 * driver for it is installed. */
export function systemOf(d, devices) {
    if (d.input || d.output) return isAsio(d.input) || isAsio(d.output) ? 'asio' : '';
    return d.system ?? (devices.inputs.some((x) => isAsio(x.id)) ? 'asio' : '');
}

/** Steinberg asks for its mark wherever ASIO is chosen. */
const asioMark = `<p class="rig-note rig-asio-mark"><img src="img/asio-compatible.svg" width="65" height="60" alt="ASIO compatible">
  <span>ASIO is a registered trademark of Steinberg Media Technologies GmbH.</span></p>`;

/** The driver behind the chosen devices, and which kind of driver suits which system (Windows). */
function driverNotes(d, devices) {
    if (!devices.exclusive) return '';
    const found = [
        devices.inputs.find((x) => x.id === d.input),
        devices.outputs.find((x) => x.id === (d.output || devices.default_output)),
    ];
    const lines = found.map((x, i) => x?.provider && `${i ? 'Output' : 'Input'} driver: ${x.provider} ${x.version}`).filter(Boolean);
    const same = lines.length === 2 && lines[0].slice('Input'.length) === lines[1].slice('Output'.length);
    const text = same ? [`Driver: ${found[0].provider} ${found[0].version}`] : lines;
    const advice = devices.asio
        ? 'Microsoft drivers may perform better with WASAPI, and vendor drivers may perform better with ASIO.'
        : 'Microsoft drivers may perform better with WASAPI.';
    return `${text.map((t) => `<p class="rig-note">${esc(t)}</p>`).join('')}<p class="rig-note">${advice}</p>`;
}

const ms = (n) => `${n.toFixed(n < 100 ? 1 : 0)} ms`;

/** What the check measured, in words. */
function latencyWords({ ms: middle, least_ms: least, most_ms: most, delivered }) {
    if (delivered < 0.97) return ['The output is skipping', 'Choose a larger buffer, or another driver.'];
    const verdict = middle <= 25 ? 'Good to play through.' : middle <= 40 ? 'You may notice the delay.' : 'Too slow to play through.';
    const varied = most - least > 5 ? ` The times varied from ${ms(least)} to ${ms(most)}.` : '';
    return [`Round trip ${ms(middle)}`, verdict + varied];
}

/** The latency check's own screen. The rig is silent for as long as it is up. */
function latencyView({ step, report, error }) {
    const button = (data, label, extra = 'btn-theme-outline') => `<button type="button" class="btn btn-sm ${extra}" data-latency="${data}" data-f="latency.${data}">${label}</button>`;
    let body;
    if (step === 'listening') body = '<p class="rig-note" role="status">Listening</p>';
    else {
        const [title, detail] = report ? latencyWords(report) : ['', ''];
        body = `${report ? `<p class="rig-latency" role="status">${esc(title)}</p><p class="rig-note">${esc(detail)}</p>` : ''}
          ${error ? `<p class="rig-note rig-error" role="alert">${esc(error)}</p>` : ''}
          ${report ? '' : `<ol class="rig-note"><li>Turn your speakers and headphones down.</li><li>Unplug your guitar.</li>
            <li>Connect a cable from your interface's output to the input your guitar uses.</li></ol>`}
          <p class="rig-note">NAM Rig stays silent until you press Done. Unplug the cable and plug your guitar back in first.</p>
          <div class="rig-actions">${button('run', report || error ? 'Check again' : 'Start', report ? 'btn-theme-outline' : 'btn-theme-primary')}${button('done', 'Done', report ? 'btn-theme-primary' : 'btn-theme-outline')}</div>`;
    }
    return `<div class="rig-list rig-sound"><h3>Latency check</h3>${body}</div>`;
}

function soundView({ settings, devices, running, calibrating, latency }) {
    if (latency) return latencyView(latency);
    const d = settings.device;
    const asio = systemOf(d, devices) === 'asio';
    const buffers = (asio ? devices.asio_buffers : devices.buffers) || [64, 128, 256];
    // A size from another system shows as the next one up, which is what the driver gives
    const shown = buffers.find((n) => n >= d.buffer) || buffers.at(-1);
    const field = (label, control) => `<label class="rig-field"><span>${label}</span>${control}</label>`;
    const select = (key, options) => `<select class="form-select" data-device="${key}" data-f="device.${key}">${options}</select>`;
    const ofKind = (list) => list.filter((x) => isAsio(x.id) === asio);
    const hasAsio = asio || devices.inputs.some((x) => isAsio(x.id));
    const system = hasAsio ? field('Audio system', `<select class="form-select" data-system data-f="system">${option('', 'WASAPI', asio ? 'asio' : '')}${option('asio', 'ASIO®', asio ? 'asio' : '')}</select>`) : '';
    const ends = asio
        ? field('Driver', select('asio', `<option value="">Choose your interface</option>${ofKind(devices.inputs).map((x) => option(x.id, x.name, d.input)).join('')}`))
        : `${field('Input', select('input', `<option value="">${devices.android ? 'Automatic' : "Choose your guitar's input"}</option>${ofKind(devices.inputs).map((x) => option(x.id, x.name, d.input)).join('')}`))}
      ${field('Output', select('output', `<option value="">${devices.android ? 'Automatic' : 'System default'}</option>${ofKind(devices.outputs).map((x) => option(x.id, x.name, d.output)).join('')}`))}`;
    const chosen = devices.fixed
        ? '<p class="rig-note">NAM Rig plays through the audio interface or headset plugged into this device.</p>'
        : ends;
    return `<div class="rig-list rig-sound">
      ${system}
      ${chosen}
      ${asio ? '' : driverNotes(d, devices)}
      ${devices.moves ? field('Background audio output', `<select class="form-select" data-background data-f="background">${[['', 'Same as NAM Rig'], ['default', 'System default'], ...devices.outputs.map((x) => [x.id, x.name])].map(([id, label]) => option(id, label, settings.background)).join('')}</select>`) : ''}
      ${field('Buffer', select('buffer', buffers.map((n) => option(n, `${n} samples`, shown)).join('')))}
      <div><button type="button" class="btn btn-sm btn-theme-outline" data-latency="open" data-f="latency.open" ${running && !calibrating ? '' : 'disabled'}>Check latency</button></div>
      <div class="rig-field"><span aria-hidden="true">Input gain (dB)</span>
        <div class="rig-stepper">
          <button type="button" class="btn btn-theme-outline" data-gain-step="-1" data-f="gainless" aria-label="Lower input gain"><i class="bi-dash-lg" aria-hidden="true"></i></button>
          <input type="number" class="form-control" data-gain data-f="gain" min="-36" max="36" step="1" value="${settings.calibration.input_db}" aria-label="Input gain (dB)">
          <button type="button" class="btn btn-theme-outline" data-gain-step="1" data-f="gainmore" aria-label="Raise input gain"><i class="bi-plus-lg" aria-hidden="true"></i></button>
        </div></div>
      <p class="rig-note">${calibrating ? 'Strum as hard as you ever play. The output is off for 10 seconds.' : 'Sets the input gain from how hard you strum.'}</p>
      <div><button type="button" class="btn btn-sm btn-theme-outline" data-calibrate data-f="calibrate" ${running && !calibrating ? '' : 'disabled'}>${calibrating ? 'Listening' : 'Calibrate'}</button></div>
      ${devices.asio ? asioMark : ''}
    </div>`;
}

export const volumeText = (db) => `${db > 0 ? '+' : ''}${db} dB`;

const level = (key, label, db, min, max) => `<label class="rig-volume">${label}<input type="range" class="form-range" data-level="${key}" data-f="level.${key}" min="${min}" max="${max}" step="1" value="${db}"><output>${volumeText(db)}</output></label>`;

/** Whether the app's other sound shares the guitar's output: only then is there a balance to set. */
const together = ({ background: to, device }, devices) => {
    // Android plays the app's sound wherever the system does, which no chosen output's id can be checked against
    if (devices.android) return true;
    // Where the rig takes its output over, the app's sound is mixed in when that output is the one it plays on
    // Where nothing can move the app's sound, it stays on the system's default
    if (!devices.moves) return !device.output || device.output === devices.default_output;
    return !to || to === device.output || (to === 'default' && !device.output);
};

/** What the app plays while the rig is on, and how loud: one bar, so the slider is plainly that part's. */
function mixHtml({ settings, devices, soloName, partsDefault }, pinned) {
    const parts = [['full', 'Full band'], ['backing', 'Backing track'], ['solo', soloName]];
    const name = parts.find(([id]) => id === settings.part)?.[1] || 'Backing track';
    return `<div class="rig-mix${pinned ? ' is-pinned' : ''}" role="group" aria-label="While NAM Rig is on">
      <select class="form-select" data-part-on data-f="parton" aria-label="While on, play">${parts.map(([id, label]) => option(id, label, settings.part)).join('')}</select>
      ${together(settings, devices) ? level('backing', `<span class="visually-hidden">${esc(name)} volume</span>`, settings.backingDb, -30, 0) : ''}
      ${partsDefault ? '' : '<button type="button" class="rig-mix-reset" data-part-reset data-f="partreset" aria-label="Reset to default" title="Reset to default"><i class="bi-arrow-counterclockwise" aria-hidden="true"></i></button>'}
    </div>`;
}

/** The power switch and what is playing, for the screen's title row. */
export function powerHtml({ running, settings, narrow }) {
    const status = running ? `On${narrow ? '' : `, playing ${settings.presets[settings.active]?.name || ''}`}` : 'Off';
    return `<span class="rig-power"><span class="rig-status">${esc(status)}</span>
      <button type="button" class="btn ${running ? 'btn-theme-primary' : 'btn-theme-outline'} rig-power-btn" data-power aria-pressed="${running}" aria-label="NAM Rig power" title="${running ? 'Turn NAM Rig off' : 'Turn NAM Rig on'}"><i class="bi-power" aria-hidden="true"></i></button></span>`;
}

export function rigHtml(state) {
    const { view, message, width, settings, menu, naming, deleting, song, edited } = state;
    const tabs = [['presets', 'Rig'], ['song', 'Automation'], ['sound', 'Interface']];
    const wide = width >= 700, phone = width < 520;
    const cards = view === 'presets'
        ? `<div class="rig-cards" role="group" aria-label="Presets">${settings.presets.map((x, i) => cardHtml(x, i, settings.active)).join('')}</div>` : '';
    return `
      <div class="rig-bar">
        <div class="rig-tabs" role="tablist">${tabs.map(([id, label]) => `<button type="button" role="tab" data-view="${id}" data-f="view.${id}" aria-selected="${view === id}">${label}</button>`).join('')}</div>
        ${view === 'presets' ? rigPicker({ settings, menu, naming, deleting, song, edited }) : ''}
      </div>
      ${message ? `<p class="rig-note rig-error" role="alert">${esc(message)}</p>` : ''}
      ${state.quiet ? `<div class="rig-offer"><p class="rig-note">The media volume is turned down, so your audio interface is quieter than it can be.</p>
        <button type="button" class="btn btn-sm btn-theme-outline" data-fill-volume data-f="fillVolume">Set to full</button></div>` : ''}
      ${state.song.ask ? `<div class="rig-offer"><p class="rig-note">This song comes with the rig ${esc(state.song.offered)}.</p>
        ${[['song', 'Use it'], ['add', 'Add to my rigs'], ['current', 'Keep mine']].map(([id, label]) => `<button type="button" class="btn btn-sm btn-theme-outline" data-answer="${id}" data-f="answer.${id}">${label}</button>`).join('')}</div>` : ''}
      ${phone ? cards : `<div class="rig-top${wide ? ' is-wide' : ''}">${cards}${mixHtml(state, false)}</div>`}
      ${view === 'song' ? songView(state) : view === 'sound' ? soundView(state) : presetsView(state)}
      ${phone ? mixHtml(state, true) : ''}`;
}
