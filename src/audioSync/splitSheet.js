// audioSync/splitSheet.js
// "Split into stems": the button beside Add stems, shown where the app can split (stemSplit.js) and the chosen recording
// is a single audio file, and the sheet that runs it. Closing the sheet with its buttons cancels a split that is running;
// a stray press outside it does not.

import { openModal, closeModal } from '../gpProcessor/mixerPanel.js';
import { getSongKey } from '../soundPlayer.js';
import { isPathKey } from '../folderLibraryPlayer.js';
import { setSlotSource } from './realAudioController.js';
import { adoptStemSet, AUDIO_FILE_SHOWN_EVENT } from './audioFilePlayer.js';
import { splitRecording, splitStatus, splittable, useCpuOnly, setCpuOnly, removeModel } from './stemSplit.js';
import { showToast } from '../utils/toast.js';

const MODAL = 'splitStemsModal';
const $ = (id) => document.getElementById(id);

const PHASES = {
    read: 'Reading the recording', model: 'Downloading the model', prepare: 'Getting ready',
    split: 'Splitting', encode: 'Saving the stems',
};
const phaseText = (phase, percent) => `${PHASES[phase] || 'Working'}…${phase === 'prepare' ? '' : ` ${percent}%`}`;

let chosen = null;     // the file the button would split
let running = null;    // { controller } while a split runs

/** Shows the button for `file` (the recording loaded in the panel), or hides it. */
async function updateSplitButton(file) {
    chosen = file || null;
    const button = $('afSplitBtn');
    if (!button) return;
    const songKey = getSongKey();
    const offer = Boolean(file) && !isPathKey(songKey) && splittable(songKey, file.id) && Boolean(await splitStatus());
    if (chosen === (file || null)) button.hidden = !offer;
}

function dismiss() {
    running?.controller.abort();
    running = null;
    closeModal(MODAL);
}

function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
}

async function openSheet(file) {
    const songKey = getSongKey();
    const info = await splitStatus({ fresh: true });
    if (!info || !songKey) return;
    const body = $('splitStemsBody');
    const size = `${Math.round(info.modelBytes / 1e6)} MB`;

    const intro = el('p', 'add-stems-intro', `Makes separate parts from “${file.name}”: guitar, bass, drums, keys, vocals and anything else. The recording stays, and the stems use its map points.`);
    // What a split takes, by what runs it (stem_split.rs). Only a graphics card can be kept off: a Mac's graphics are part
    // of its one chip, and the processor takes over there by itself if they cannot run the model.
    const takes = {
        card: 'It takes under a minute with a fast graphics card and several minutes without one, and needs about 5 GB of free memory.',
        apple: 'It usually takes under a minute, longer the first time, and needs about 4 GB of free memory.',
    }[info.graphics] || 'It takes several minutes. Keep MajesticTab open until it is done.';
    const card = info.graphics === 'card';
    const needs = el('p', 'add-stems-intro', `${takes}${info.modelInstalled ? '' : ` The first split downloads a ${size} model.`}`);

    const device = el('label', 'split-stems-option');
    const box = el('input', 'form-check-input');
    box.type = 'checkbox';
    box.checked = useCpuOnly();
    box.addEventListener('change', () => setCpuOnly(box.checked));
    device.append(box, el('span', null, 'Do not use the graphics card'));

    const note = el('div', 'add-stems-notes');
    note.setAttribute('role', 'status');
    const say = (text) => note.replaceChildren(...(text ? [el('p', null, text)] : []));

    const actions = el('div', 'add-stems-actions');
    const remove = el('button', 'btn btn-sm rec-text-btn split-stems-remove', `Remove the model (${size})`);
    remove.type = 'button';
    remove.hidden = !info.modelInstalled;
    remove.addEventListener('click', async () => {
        remove.disabled = true;
        try {
            await removeModel();
            await splitStatus({ fresh: true });
            openSheet(file);
        } catch (e) {
            say(String(e?.message || e));
            remove.disabled = false;
        }
    });
    const cancel = el('button', 'btn btn-sm btn-theme-outline', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', dismiss);
    const go = el('button', 'btn btn-sm btn-theme-primary add-stems-go', info.modelInstalled ? 'Split into stems' : 'Download and split');
    go.type = 'button';
    go.addEventListener('click', async () => {
        if (running) return;
        const run = running = { controller: new AbortController() };
        go.disabled = box.disabled = true;
        remove.hidden = true;
        say(phaseText('read', 0));
        try {
            const done = await splitRecording(songKey, file, {
                cpu: card && box.checked, signal: run.controller.signal,
                onProgress: (phase, percent) => { if (running === run) say(phaseText(phase, percent)); },
            });
            if (running !== run) return;
            running = null;
            if (getSongKey() === songKey) {
                setSlotSource('local', 'original');
                setSlotSource('local', 'backing');
                await adoptStemSet(done.lead);
            }
            closeModal(MODAL);
            showToast(`Split into ${done.count} stems`, 'success');
        } catch (e) {
            if (running !== run) return;
            running = null;
            if (e.name !== 'AbortError') console.warn('[Split stems] could not split:', e);
            say(e.name === 'AbortError' ? '' : (e.message || 'The song could not be split'));
            go.disabled = box.disabled = false;
        }
    });
    actions.append(remove, cancel, go);
    body.replaceChildren(intro, needs, ...(card ? [device] : []), note, actions);
    openModal(MODAL);
    go.focus();
}

export function initSplitSheet() {
    const button = $('afSplitBtn');
    if (!button || !$(MODAL)) return;
    window.addEventListener(AUDIO_FILE_SHOWN_EVENT, (e) => updateSplitButton(e.detail));
    button.addEventListener('click', () => {
        // One split at a time: the sheet of the one that runs stays as it is
        if (running) openModal(MODAL);
        else if (chosen) openSheet(chosen);
    });
    $(`${MODAL}CloseBtn`)?.addEventListener('click', dismiss);
    $(MODAL).addEventListener('click', (e) => { if (e.target === $(MODAL) && !running) dismiss(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !running && $(MODAL).classList.contains('show')) dismiss(); });
}
