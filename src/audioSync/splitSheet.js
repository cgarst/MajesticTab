// audioSync/splitSheet.js
// The "Split into stems" view of Edit sounds (soundEdit.js), shown where the app can split (stemSplit.js) a single audio
// file: also the step offered right after a full band file is added. Cancel, Back's replacement while it runs, and the
// dialog's close button stop a split; a stray press outside the dialog does not.

import { getSongKey } from '../songState.js';
import { setSlotSource, pauseRealAudio, applyEmbeddedAudioMode } from './realAudioController.js';
import { saveRecord } from './syncStore.js';
import { adoptStemSet } from './audioFilePlayer.js';
import { splitRecording, splitStatus, splittable, splitUnfinished, useCpuOnly, setCpuOnly, removeModel, useDefaultModel, lowMemoryWarning } from './stemSplit.js';
import { chooseModel } from './chooseModel.js';
import { showToast } from '../utils/toast.js';
import { startBackgroundTask } from '../utils/backgroundTask.js';

const PHASES = {
    read: 'Reading the recording', model: 'Downloading the model', prepare: 'Getting ready',
    split: 'Separating', encode: 'Saving the tracks', save: 'Adding to your library',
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

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgPath = (parent, className, d) => {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', className);
    path.setAttribute('d', d);
    path.setAttribute('pathLength', '1');
    parent.append(path);
    return path;
};

/**
 * The picture: one line (the song) splitting into four lanes. It keeps its place in every state; only the dot and the
 * light on the lines change. idle: the dot breathes. starting: one burst of light runs out along the lines. running:
 * light flows out along them without end. The lanes are one group at one opacity, so they do not add up where they meet.
 */
function splitAnimStage() {
    const stage = el('div', 'split-stage');
    stage.setAttribute('aria-hidden', 'true');
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 300 300');
    const trunk = 'M 8 150 L 60 150';
    const lanes = [25, 100, 200, 275].map((y) => `M 60 150 C 150 150, 160 ${y}, 290 ${y}`);
    const base = document.createElementNS(SVG_NS, 'g');
    base.setAttribute('class', 'split-lanes');
    for (const d of [trunk, ...lanes]) svgPath(base, 'split-lane', d);
    svg.append(base);
    svgPath(svg, 'split-burst b0', trunk);
    lanes.forEach((d, i) => svgPath(svg, `split-burst b${i + 1}`, d));
    svgPath(svg, 'split-flow t0', trunk);
    lanes.forEach((d, i) => svgPath(svg, `split-flow f${i}`, d));
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('class', 'split-dot');
    dot.setAttribute('cx', '9');
    dot.setAttribute('cy', '150');
    dot.setAttribute('r', '6');
    svg.append(dot);
    stage.append(svg);
    return stage;
}

/**
 * Draws the split of `file` (`{ id, name }`) into `body`.
 * @param {object} opts
 * @param {string} [opts.cancelText] the way out: "Not now" when the split is offered after an add
 * @param {() => void} opts.onCancel
 * @param {() => void} opts.onDone
 * @param {(running: boolean) => void} [opts.onRunning] the split started (true) or stopped on an error (false)
 */
export async function renderSplit(body, file, opts) {
    const songKey = getSongKey();
    const info = await splitStatus({ fresh: true });
    if (!info || !songKey || !body.isConnected) return;
    const size = `${Math.round(info.modelBytes / 1e6)} MB`;
    const card = info.graphics === 'card';
    // How long it takes, by what runs it (stem_split.rs). Only a graphics card can be kept off: a Mac's graphics are part
    // of its one chip, and the processor takes over there by itself if they cannot run the model.
    const quick = card || info.graphics === 'apple';
    const background = info.graphics === 'phone' ? Boolean(info.background) : Boolean(globalThis.window?.AndroidBackgroundTasks);
    const stay = quick ? '' : (background ? 'You can switch apps' : 'Keep MajesticTab open');

    const source = el('p', 'split-stems-file', file.name);
    source.title = file.name;
    const needs = el('p', 'split-caption', `Runs on this device · ${quick ? 'about a minute' : 'a few minutes'}`);
    const download = el('p', 'split-caption', `Downloads a ${size} model first`);
    download.hidden = info.modelInstalled;
    const own = el('p', 'split-caption', info.customModel ? `Uses your model file, ${info.customModel}` : '');
    own.hidden = !info.customModel;
    const low = el('p', 'split-caption', lowMemoryWarning(info));
    low.hidden = !low.textContent;

    const device = el('label', 'split-stems-option');
    const box = el('input', 'form-check-input');
    box.type = 'checkbox';
    box.checked = !useCpuOnly();
    box.addEventListener('change', () => setCpuOnly(!box.checked));
    device.append(box, el('span', null, 'Use GPU acceleration'));

    const stage = splitAnimStage();
    const note = el('div', 'add-stems-notes');
    note.setAttribute('role', 'status');
    const say = (text) => note.replaceChildren(...(text ? [el('p', null, text)] : []));
    if (!running && splitUnfinished(file.id)) say('The last split of this file did not finish.');

    // What is shown while it runs: the progress and the step, in the same place as the file name and notes
    const percentEl = el('div', 'split-percent', '0%');
    percentEl.setAttribute('aria-hidden', 'true');
    const phaseEl = el('p', 'split-phase', PHASES.read);
    phaseEl.setAttribute('role', 'status');
    const stayEl = el('p', 'split-stay', stay);

    // One button on the left: a file in place of the download, or a way back from what is there
    const choose = el('button', 'btn btn-sm rec-text-btn split-stems-remove', 'Choose model file');
    choose.type = 'button';
    choose.hidden = info.modelInstalled;
    choose.addEventListener('click', () => chooseModel({
        onBusy: (busy) => { choose.disabled = go.disabled = busy; say(busy ? 'Checking the model file' : ''); },
        onDone: () => renderSplit(body, file, opts),
    }));
    const remove = el('button', 'btn btn-sm rec-text-btn split-stems-remove', info.customModel ? 'Use the default model' : `Remove the model (${size})`);
    remove.type = 'button';
    remove.hidden = !info.customModel && (!info.modelInstalled || Boolean(info.bundled));
    remove.addEventListener('click', async () => {
        remove.disabled = true;
        try {
            await (info.customModel ? useDefaultModel() : removeModel());
            await splitStatus({ fresh: true });
            renderSplit(body, file, opts);
        } catch (e) {
            say(String(e?.message || e));
            remove.disabled = false;
        }
    });
    const stop = () => { cancelSplit(); opts.onCancel(); };
    const cancel = el('button', 'btn btn-sm rec-text-btn', opts.cancelText || 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', stop);
    const cancelRun = el('button', 'btn btn-sm rec-text-btn split-cancel-run', 'Cancel');
    cancelRun.type = 'button';
    cancelRun.addEventListener('click', stop);
    const go = el('button', 'btn btn-sm btn-theme-primary add-stems-go', 'Separate instruments');
    go.type = 'button';

    // idle -> starting (the burst, 450ms) -> running; an error or a stop goes back to idle. Each state shows one layer of
    // text and one row of buttons (both layers share a grid cell, so nothing below the picture moves).
    const idleInfo = el('div', 'split-layer split-layer-idle');
    idleInfo.append(source, needs, download, own, low, ...(card ? [device] : []), note);
    const runInfo = el('div', 'split-layer split-layer-run');
    runInfo.append(percentEl, phaseEl, stayEl);
    const infoBox = el('div', 'split-info');
    infoBox.append(idleInfo, runInfo);
    const idleRow = el('div', 'split-layer split-row split-layer-idle');
    idleRow.append(choose, remove, cancel, go);
    const runRow = el('div', 'split-layer split-row split-layer-run');
    runRow.append(cancelRun);
    const actions = el('div', 'add-stems-actions se-actions split-actions');
    actions.append(idleRow, runRow);
    const view = el('div', 'split-view');
    view.append(stage, infoBox, actions);

    let startTimer = 0;
    const setState = (state) => {
        view.dataset.state = state;
        for (const layer of view.querySelectorAll('.split-layer-idle')) layer.inert = state !== 'idle';
        for (const layer of view.querySelectorAll('.split-layer-run')) layer.inert = state === 'idle';
    };
    setState('idle');

    go.addEventListener('click', async () => {
        if (running) return;
        const run = running = { controller: new AbortController() };
        go.disabled = box.disabled = true;
        percentEl.textContent = '0%';
        phaseEl.textContent = PHASES.read;
        say('');
        const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        setState(reduced ? 'running' : 'starting');
        if (!reduced) startTimer = setTimeout(() => { if (running === run) setState('running'); }, 450);
        cancelRun.focus({ preventScroll: true });
        opts.onRunning?.(true);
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
                onProgress: (phase, _percent, overall) => {
                    if (running !== run) return;
                    percentEl.textContent = `${overall}%`;
                    phaseEl.textContent = PHASES[phase] || 'Working';
                    bg.update({
                        detail: `${PHASES[phase] || 'Working'} · ${file.name}`,
                        percent: overall,
                        indeterminate: phase === 'prepare' || phase === 'save',
                    });
                },
            });
            if (running !== run) { bg.end('cancelled'); return; }
            running = null;
            // Stems of a stored mix play with its map; the Guitar Pro file's own points go with the stems themselves
            if (file.points?.length) saveRecord(songKey, { kind: 'local', audioId: done.lead.id, name: done.lead.name, durationMs: done.lead.durationMs ?? null, fingerprint: done.lead.fingerprint }, file.points);
            if (getSongKey() === songKey) {
                if (file.embedded) pauseRealAudio();
                setSlotSource('local', 'original');
                setSlotSource('local', 'backing');
                await adoptStemSet(done.lead);
                applyEmbeddedAudioMode();
            }
            bg.end('done', `Separated into ${done.count} tracks`);
            opts.onDone();
            showToast(`Separated into ${done.count} tracks`, 'success');
        } catch (e) {
            if (running !== run) { bg.end('cancelled'); return; }
            running = null;
            clearTimeout(startTimer);
            setState('idle');
            if (e.name !== 'AbortError') {
                console.warn('[Split stems] could not split:', e);
                bg.end('error', e.message || 'The song could not be split');
            } else {
                bg.end('cancelled');
            }
            say(e.name === 'AbortError' ? '' : (e.message || 'The song could not be split'));
            go.disabled = box.disabled = false;
            opts.onRunning?.(false);
            go.focus({ preventScroll: true });
        }
    });
    body.replaceChildren(view);
    go.focus({ preventScroll: true });
}
