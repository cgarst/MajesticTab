// audioSync/splitSheet.js
// The "Split into stems" view of Edit sounds (soundEdit.js), shown where the app can split (stemSplit.js) a single audio
// file: also the step offered right after a full band file is added. Cancel, Back's replacement while it runs, and the
// dialog's close button stop a split; a stray press outside the dialog does not.

import { getSongKey } from '../soundPlayer.js';
import { setSlotSource } from './realAudioController.js';
import { adoptStemSet } from './audioFilePlayer.js';
import { splitRecording, splitStatus, splittable, splitUnfinished, useCpuOnly, setCpuOnly, removeModel } from './stemSplit.js';
import { showToast } from '../utils/toast.js';
import { startBackgroundTask } from '../utils/androidBackgroundTask.js';

const PHASES = {
    read: 'Reading the recording', model: 'Downloading the model', prepare: 'Getting ready',
    split: 'Separating', encode: 'Saving the tracks', save: 'Adding to your library',
};
const phaseText = (phase, percent) => `${PHASES[phase] || 'Working'}…${phase === 'prepare' || phase === 'save' ? '' : ` ${percent}%`}`;
const overallPercent = (phase, percent) => {
    const p = Math.max(0, Math.min(100, Number(percent) || 0));
    if (phase === 'read') return Math.round(p * 0.05);
    if (phase === 'model') return 5 + Math.round(p * 0.10);
    if (phase === 'prepare') return 15;
    if (phase === 'split') return 15 + Math.round(p * 0.70);
    if (phase === 'encode') return 85 + Math.round(p * 0.13);
    if (phase === 'save') return 98;
    return p;
};

let running = null;    // { controller } while a split runs

export const splitRunning = () => Boolean(running);

/** Stops a split that is running; nothing half-made is kept. */
export function cancelSplit() {
    running?.controller.abort();
    running = null;
}

/** Can this song's file be split here? Only where the build has the separator. */
export async function canSplit(audioId) {
    const songKey = getSongKey();
    return Boolean(songKey) && splittable(songKey, audioId) && Boolean(await splitStatus());
}

function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
}

function splitAnimStage() {
    const stage = el('div', 'se-anim-stage');
    stage.setAttribute('aria-hidden', 'true');
    stage.hidden = true;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'se-stem-anim');
    svg.setAttribute('viewBox', '0 0 300 96');
    const paths = [
        'M 10 48 C 110 48, 120 14, 290 14',
        'M 10 48 C 110 48, 120 36, 290 36',
        'M 10 48 C 110 48, 120 60, 290 60',
        'M 10 48 C 110 48, 120 82, 290 82',
    ];
    for (const d of paths) {
        const lane = document.createElementNS(svgNS, 'path');
        lane.setAttribute('class', 'se-stem-lane');
        lane.setAttribute('d', d);
        svg.append(lane);
    }
    paths.forEach((d, i) => {
        const pulse = document.createElementNS(svgNS, 'path');
        pulse.setAttribute('class', `se-stem-pulse p${i + 1}`);
        pulse.setAttribute('d', d);
        svg.append(pulse);
    });
    stage.append(svg);
    return stage;
}

/**
 * Draws the split of `file` (`{ id, name }`) into `body`.
 * @param {object} opts
 * @param {Node[]} [opts.preview] what the parts will play, shown above the cost
 * @param {string} [opts.cancelText] the way out: "Not now" when the split is offered after an add
 * @param {() => void} opts.onCancel
 * @param {() => void} opts.onDone
 * @param {() => void} [opts.onRunning] the split started
 */
export async function renderSplit(body, file, opts) {
    const songKey = getSongKey();
    const info = await splitStatus({ fresh: true });
    if (!info || !songKey || !body.isConnected) return;
    const size = `${Math.round(info.modelBytes / 1e6)} MB`;

    const source = el('p', 'split-stems-file', file.name);
    source.title = file.name;
    // What a split takes, by what runs it (stem_split.rs). Only a graphics card can be kept off: a Mac's graphics are part
    // of its one chip, and the processor takes over there by itself if they cannot run the model.
    const takes = {
        card: 'Under a minute with a fast graphics card, several without. Needs 5 GB of free memory.',
        apple: 'Usually under a minute. Needs 4 GB of free memory.',
        phone: info.background
            ? 'A few minutes at most. You can leave MajesticTab: it runs slower then, and finishes when you come back.'
            : 'A few minutes at most. Keep MajesticTab open.',
    }[info.graphics] || (globalThis.window?.AndroidBackgroundTasks
        ? 'Takes several minutes. You can switch apps while it runs.'
        : 'Takes several minutes. Keep MajesticTab open.');
    const card = info.graphics === 'card';
    const needs = el('p', 'add-stems-intro', `Runs on this device. ${takes}${info.modelInstalled ? '' : ` Downloads a ${size} model the first time.`}`);

    const device = el('label', 'split-stems-option');
    const box = el('input', 'form-check-input');
    box.type = 'checkbox';
    box.checked = useCpuOnly();
    box.addEventListener('change', () => setCpuOnly(box.checked));
    device.append(box, el('span', null, 'Do not use the graphics card'));

    const stage = splitAnimStage();
    const note = el('div', 'add-stems-notes');
    note.setAttribute('role', 'status');
    const say = (text) => note.replaceChildren(...(text ? [el('p', null, text)] : []));
    if (!running && splitUnfinished(file.id)) say('The last split of this file did not finish.');

    const actions = el('div', 'add-stems-actions se-actions');
    const remove = el('button', 'btn btn-sm rec-text-btn split-stems-remove', `Remove the model (${size})`);
    remove.type = 'button';
    remove.hidden = !info.modelInstalled;
    remove.addEventListener('click', async () => {
        remove.disabled = true;
        try {
            await removeModel();
            await splitStatus({ fresh: true });
            renderSplit(body, file, opts);
        } catch (e) {
            say(String(e?.message || e));
            remove.disabled = false;
        }
    });
    const cancel = el('button', 'btn btn-sm rec-text-btn', opts.cancelText || 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => { cancelSplit(); opts.onCancel(); });
    const go = el('button', 'btn btn-sm btn-theme-primary add-stems-go', 'Separate instruments');
    go.type = 'button';
    go.addEventListener('click', async () => {
        if (running) return;
        const run = running = { controller: new AbortController() };
        go.disabled = box.disabled = true;
        remove.hidden = true;
        stage.hidden = false;
        cancel.textContent = 'Cancel';
        opts.onRunning?.();
        say(phaseText('read', 0));
        const bg = startBackgroundTask({
            kind: 'split',
            title: 'Separating instruments',
            detail: `${PHASES.read} · ${file.name}`,
            indeterminate: false,
            onCancel: () => { cancelSplit(); opts.onCancel(); },
        });
        try {
            const done = await splitRecording(songKey, file, {
                cpu: card && box.checked, signal: run.controller.signal,
                onProgress: (phase, percent) => {
                    if (running !== run) return;
                    say(phaseText(phase, percent));
                    bg.update({
                        detail: `${PHASES[phase] || 'Working'} · ${file.name}`,
                        percent: overallPercent(phase, percent),
                        indeterminate: phase === 'prepare' || phase === 'save',
                    });
                },
            });
            if (running !== run) { bg.end('cancelled'); return; }
            running = null;
            if (getSongKey() === songKey) {
                setSlotSource('local', 'original');
                setSlotSource('local', 'backing');
                await adoptStemSet(done.lead);
            }
            bg.end('done', `Separated into ${done.count} tracks`);
            opts.onDone();
            showToast(`Separated into ${done.count} tracks`, 'success');
        } catch (e) {
            if (running !== run) { bg.end('cancelled'); return; }
            running = null;
            stage.hidden = true;
            if (e.name !== 'AbortError') {
                console.warn('[Split stems] could not split:', e);
                bg.end('error', e.message || 'The song could not be split');
            } else {
                bg.end('cancelled');
            }
            say(e.name === 'AbortError' ? '' : (e.message || 'The song could not be split'));
            go.disabled = box.disabled = false;
            opts.onRunning?.();
        }
    });
    actions.append(remove, cancel, go);
    body.replaceChildren(stage, source, ...(opts.preview || []), needs, ...(card ? [device] : []), note, actions);
    go.focus({ preventScroll: true });
}
