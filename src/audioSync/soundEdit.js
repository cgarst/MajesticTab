// audioSync/soundEdit.js
// "Edit sounds": the one place that changes what Full band, Backing, Solo and the Synth have. The Sound panel chooses what
// plays and mixes it; adding, moving, removing, splitting and relinking happen here.
//
// One dialog (#soundEditModal) with views and one back control. A view is `{ view, ...params }`; `open` starts at one and
// the views below it are a stack. Each view draws into its own wrapper, so a late answer for a view that was left has
// nowhere to land. The adds themselves stay where they were: soundPlayer.js (videos), audioFilePlayer.js (files),
// addStems.js (stem files), splitSheet.js (split) and classtab/midiSynth.js (MIDI).
//
// Others ask for it with a `majestictab:edit-sounds` event (`detail` is a view): an empty part, the dock's Backing or Solo
// with nothing attached, a missing file.

import { openModal, closeModal } from '../gpProcessor/mixerPanel.js';
import { pauseSynthPlayer, clearSynthHighlights } from '../gpProcessor/gpPlayer.js';
import { setActiveAudioMode } from '../utils/navigationUtils.js';
import { showToast } from '../utils/toast.js';
import { offerMapping } from './mapRow.js';
import { isShown } from '../utils/readerPanels.js';
import { getInstrumentMode } from '../utils/tuningUtils.js';
import { getSongKey, addVideo, buildQuery, getDefaultQuery, extractVideoId, partVideos, moveVideoChoice, removeVideoChoice, getVideoInfo, VIDEO_LIST_CHANGED_EVENT } from '../soundPlayer.js';
import { pathVideoSharesRecording, isPathKey } from '../folderLibraryPlayer.js';
import { switchRealAudioSlot, slotSelection, hasEmbeddedAudio } from './realAudioController.js';
import { addAudioFile, fileEntries, filesForPart, looseStemEntries, missingFiles, moveFile, removeFile, startRelink } from './audioFilePlayer.js';
import { renderAddStems, stemsBusy, STEM_FILE_TYPES } from './addStems.js';
import { renderSplit, canSplit, splitRunning, cancelSplit } from './splitSheet.js';
import { splitStatus } from './stemSplit.js';
import { midiLinkState, linkMidiFile, unlinkMidiFile } from '../classtab/midiSynth.js';
import { previewLines, stemPartTexts, NOTHING } from './soundPreview.js';
import { SLOTS, SLOT_NAME, otherSlots } from './slots.js';
import { SYNC_CHANGED_EVENT } from './syncStore.js';
import { AUDIO_FILES_CHANGED_EVENT } from './audioBackup.js';
import { isJamHosting } from './jamBridge.js';

export const EDIT_SOUNDS_EVENT = 'majestictab:edit-sounds';

const MODAL = 'soundEditModal';
const EMBEDDED_TITLE = 'Audio in the Guitar Pro file';
const $ = (id) => document.getElementById(id);

let stack = [];       // views under the current one
let current = null;
let adding = false;   // a file is being saved: the dialog stays until it is done
let songAtOpen = '';

const isOpen = () => $(MODAL)?.classList.contains('show') && !$(MODAL).classList.contains('is-closing');
const locked = () => adding || stemsBusy() || splitRunning();

function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
}

function button(className, text, onClick) {
    const b = el('button', className, text);
    b.type = 'button';
    if (onClick) b.addEventListener('click', onClick);
    return b;
}

const heading = (text) => el('h3', 'se-heading', text);
const note = (text) => el('p', 'se-note', text);

/** A row that leads somewhere: a title, a second line, and on the right how far it reaches. */
function row(title, sub, onClick, reach = '') {
    const b = button('se-row', null, onClick);
    const t = el('span', 'se-row-text');
    t.append(el('span', 'se-row-title', title));
    if (sub) t.append(el('span', 'se-row-sub', sub));
    b.append(t);
    if (reach) b.append(el('span', 'se-reach', reach));
    const chev = el('i', 'bi-chevron-right se-chev');
    chev.setAttribute('aria-hidden', 'true');
    b.append(chev);
    return b;
}

/** A row that only says what is there. */
function fact(title, sub, action = null) {
    const box = el('div', 'se-fact');
    const t = el('span', 'se-row-text');
    t.append(el('span', 'se-row-title', title));
    if (sub) t.append(el('span', 'se-row-sub', sub));
    box.append(t);
    if (action) box.append(action);
    return box;
}

function segmented(label, selected, onPick, parts = SLOTS) {
    const group = el('div', 'se-seg');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', label);
    for (const part of parts) {
        const b = button('btn', SLOT_NAME[part], () => {
            group.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
            onPick(part);
        });
        b.setAttribute('aria-pressed', String(part === selected));
        group.append(b);
    }
    return group;
}

function actions(...children) {
    const box = el('div', 'se-actions');
    box.append(...children);
    return box;
}

const primary = (text, onClick) => button('btn btn-theme-primary se-primary', text, onClick);

function pickFiles(accept, multiple, onFiles) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.addEventListener('change', () => { const files = [...(input.files || [])]; if (files.length) onFiles(files); });
    input.click();
}

// --- What the parts play now ------------------------------------------------------------------------------------------

const stemSets = () => fileEntries({ include: (f, metas) => Boolean(metas[`local_${f.id}`]?.stems?.length) });

function currentTexts() {
    const files = fileEntries();
    const sets = stemSets();
    const texts = {};
    for (const part of SLOTS) {
        const sel = slotSelection(part);
        if (!sel) continue;
        if (sel.kind === 'embedded') texts[part] = EMBEDDED_TITLE;
        else if (sel.kind === 'youtube') texts[part] = getVideoInfo(sel.videoId)?.title || 'A video';
        else {
            const set = sets.find((e) => e.file.id === sel.audioId);
            if (set) texts[part] = stemPartTexts(set.stems, getInstrumentMode())[part];
            else texts[part] = files.find((e) => e.file.id === sel.audioId)?.title || 'An audio file';
        }
    }
    return texts;
}

/** The three lines under an add form. `update(change)` redraws them. */
function preview(title, change) {
    const box = el('div', 'se-preview');
    box.setAttribute('aria-live', 'polite');
    const update = (next, heads = title) => {
        box.replaceChildren(heading(heads));
        for (const line of previewLines(currentTexts(), next, getInstrumentMode())) {
            const r = el('div', line.changes ? 'se-line is-new' : 'se-line');
            r.append(el('span', 'se-line-part', SLOT_NAME[line.part]), el('span', 'se-line-text', line.text), el('span', 'se-line-mark', line.changes ? 'Changes' : ''));
            box.append(r);
        }
    };
    update(change);
    return { node: box, update };
}

// --- Moving between views ---------------------------------------------------------------------------------------------

function show(next, direction = 'fwd') {
    current = next;
    const body = $('soundEditBody');
    const wrap = el('div', `se-view se-${direction}`);
    body.replaceChildren(wrap);
    const title = VIEWS[next.view](wrap, next);
    // The item a view was about can be gone (removed, or relinked)
    if (title === null) { back(); return; }
    $('soundEditTitle').textContent = title;
    chrome();
    if (direction !== 'none') {
        body.scrollTop = 0;
        $('soundEditTitle').focus({ preventScroll: true });
    }
}

function chrome() {
    const backBtn = $('soundEditBackBtn');
    backBtn.classList.toggle('invisible', !stack.length);
    backBtn.disabled = !stack.length || locked();
}

const go = (next) => { stack.push(current); show(next); };

function back() {
    if (locked()) return;
    const previous = stack.pop();
    if (previous) show(previous, 'back');
    else if (current?.view !== 'home') show({ view: 'home' }, 'back');
}

const home = () => { stack = []; show({ view: 'home' }, 'back'); };

function close(message = '') {
    adding = false;
    closeModal(MODAL);
    $('soundToggleBtn')?.focus({ preventScroll: true });
    if (message) showToast(message, 'success');
}

/** Closes after a recording was added to a part, saying so, with Map it now when it has no map. */
function added(message) {
    close();
    offerMapping(message);
}

/** Opens the dialog at `target`. Anything but home has home under it. */
export function openSoundEdit(target = { view: 'home' }) {
    if (!$(MODAL) || !getSongKey()) return;
    // A browser without its library changes nothing: the panel is all it has
    if (document.documentElement.classList.contains('no-library')) {
        if (!isShown($('ytDropdownPanel'))) $('soundToggleBtn')?.click();
        return;
    }
    songAtOpen = getSongKey();
    stack = target.view === 'home' ? [] : [{ view: 'home' }];
    openModal(MODAL);
    show(target);
}

/** The Original becomes the sound: what is added here is heard there. */
function useOriginal() {
    if ($('ytToggleBtn')?.classList.contains('active-audio-mode')) return;
    pauseSynthPlayer();
    clearSynthHighlights();
    setActiveAudioMode('youtube');
}

// --- Views. Each draws into `wrap` and returns its title, or null when what it shows is gone ----------------------------

function homeView(wrap) {
    const mode = getInstrumentMode();
    const sets = stemSets();
    wrap.append(heading('Stems'));
    for (const set of sets) wrap.append(row(set.title, set.detail, () => go({ view: 'detail', kind: 'file', id: set.file.id, part: 'original' })));
    const add = row('Add stems', 'A file for each instrument', () => go({ view: 'stems' }), 'All three modes');
    wrap.append(add);
    splitStatus().then((info) => {
        if (info && !isPathKey(getSongKey())) add.querySelector('.se-row-sub').textContent = 'Split a full band recording, or add your own stem files';
    });

    const missing = missingFiles();
    for (const part of SLOTS) {
        wrap.append(heading(SLOT_NAME[part]));
        let any = false;
        if (part === 'original' && hasEmbeddedAudio()) { wrap.append(fact(EMBEDDED_TITLE, 'Stored in the song file')); any = true; }
        const sel = slotSelection(part);
        for (const e of fileEntries({ include: filesForPart(part, sel), slot: part })) {
            if (e.stems) continue;
            wrap.append(row(e.title, e.detail, () => go({ view: 'detail', kind: 'file', id: e.file.id, part })));
            any = true;
        }
        if (part === 'original') {
            for (const m of missing) {
                wrap.append(row(m.name || 'Audio file', 'Not on this device', () => go({ view: 'detail', kind: 'missing', id: m.audioId })));
                any = true;
            }
        }
        for (const v of partVideos(part)) {
            wrap.append(row(v.title, v.detail, () => go({ view: 'detail', kind: 'video', id: v.videoId, part })));
            any = true;
        }
        // A set is listed once, under Stems; each part it feeds says what it gets
        for (const set of sets) {
            const text = stemPartTexts(set.stems, mode)[part];
            if (text.startsWith('Not offered')) continue;
            wrap.append(note(`Stems: ${text.charAt(0).toLowerCase()}${text.slice(1)}`));
            any = true;
            break;
        }
        if (!any) wrap.append(note(NOTHING));
        wrap.append(button('se-add', `Add to ${SLOT_NAME[part]}`, () => go({ view: 'type', part })));
    }

    const loose = looseStemEntries();
    if (loose.length) {
        wrap.append(heading('Loose stem files'));
        for (const e of loose) wrap.append(row(e.title, e.detail, () => go({ view: 'detail', kind: 'loose', id: e.file.id })));
    }

    const midi = midiLinkState();
    if (midi) {
        wrap.append(heading('Synth'), row(midi.linked ? (midi.name || 'Linked MIDI file') : 'Link a MIDI file',
            midi.linked ? 'MIDI file' : 'Notes for the synth to play', () => go({ view: 'midi' })));
    }
    return 'Edit sounds';
}

function typeView(wrap, { part }) {
    wrap.append(heading('What do you have?'));
    wrap.append(row('YouTube video', 'A link, or search by song', () => go({ view: 'video', part })));
    const file = row('Audio file', 'One recording on this device', () => go({ view: 'file', part }));
    if (part === 'original') {
        splitStatus().then((info) => {
            if (info && !isPathKey(getSongKey())) file.querySelector('.se-row-sub').textContent = 'The full song. You can split it into stems next';
        });
    }
    wrap.append(file);
    return `Add to ${SLOT_NAME[part]}`;
}

function videoView(wrap, params) {
    let part = params.part;
    const input = el('input', 'form-control se-field');
    input.type = 'text';
    input.id = 'soundEditVideoInput';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = params.draft ?? buildQuery(part);
    const label = el('label', 'se-heading', 'Link or search');
    label.htmlFor = input.id;
    const reset = button('btn rec-text-btn', 'Reset', () => { input.value = getDefaultQuery(part); sync(); });
    reset.title = "Reset to the song's own search";
    const external = el('a', 'btn rec-text-btn', 'Open on YouTube');
    external.target = '_blank';
    external.rel = 'noopener noreferrer';
    const lines = preview('After adding', { type: 'video', part });
    const submit = primary('Search and add', () => {
        const text = input.value.trim();
        if (!text) return;
        close();
        useOriginal();
        switchRealAudioSlot(part);
        addVideo(text);
        // A video that was searched for arrives when it arrives
        offerMapping('Video added', { waitMs: 10000, onlyIfUnmapped: true });
    });
    function sync() {
        const text = input.value.trim();
        const id = extractVideoId(text);
        params.draft = input.value;
        submit.textContent = id ? 'Add video' : 'Search and add';
        submit.disabled = !text;
        reset.hidden = input.value === getDefaultQuery(part);
        external.href = id ? `https://www.youtube.com/watch?v=${id}` : `https://www.youtube.com/results?search_query=${encodeURIComponent(text)}`;
    }
    input.addEventListener('input', sync);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit.click(); } });
    const pick = segmented('Use as', part, (next) => {
        // The app's own search follows the part; what the person typed stays
        if (input.value === buildQuery(part)) input.value = buildQuery(next);
        part = params.part = next;
        lines.update({ type: 'video', part });
        sync();
    });
    const links = el('div', 'se-links');
    links.append(reset, external);
    wrap.append(heading('Use as'), pick, label, input, links, note('A link is added as it is. A search adds the first match.'), lines.node, actions(submit));
    sync();
    return 'YouTube video';
}

function fileView(wrap, params) {
    const chosen = params.file || null;
    const choose = () => pickFiles(STEM_FILE_TYPES, false, ([file]) => { params.file = file; show(params, 'none'); });
    wrap.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); wrap.classList.add('is-drop'); });
    wrap.addEventListener('dragleave', () => wrap.classList.remove('is-drop'));
    wrap.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        wrap.classList.remove('is-drop');
        const file = e.dataTransfer?.files?.[0];
        if (file && !adding) { params.file = file; show(params, 'none'); }
    });
    if (!chosen) {
        wrap.append(note('Choose a recording of the song from this device.'));
        if (params.part === 'original') {
            const next = note('Next, you can split this recording into stems, so Backing and Solo come from the same file.');
            next.hidden = true;
            splitStatus().then((info) => { next.hidden = !info || isPathKey(getSongKey()); });
            wrap.append(next);
        }
        wrap.append(actions(primary('Choose file', choose)));
        return 'Audio file';
    }
    const megabytes = `${(chosen.size / (1024 * 1024)).toFixed(1)} MB`;
    wrap.append(fact(chosen.name, megabytes, button('btn rec-text-btn', 'Change', choose)));
    const change = () => ({ type: 'file', part: params.part, name: chosen.name, alternate: params.part === 'original' && keep.checked });
    const keepRow = el('label', 'se-check');
    const keep = el('input', 'form-check-input');
    keep.type = 'checkbox';
    keep.checked = Boolean(params.keep);
    const keepText = el('span', 'se-row-text');
    keepText.append(el('span', 'se-row-title', 'Keep the current one playing'), el('span', 'se-row-sub', 'Adds this as another version, such as a live take'));
    keepRow.append(keep, keepText);
    const canKeep = () => params.part === 'original' && Boolean(slotSelection('original'));
    keepRow.hidden = !canKeep();
    const offer = note('Next, you can split this recording into stems, so Backing and Solo come from the same file.');
    const offerShown = () => splitStatus().then((info) => { offer.hidden = !info || isPathKey(getSongKey()) || params.part !== 'original' || keep.checked; });
    offer.hidden = true;
    const lines = preview('After adding', change());
    const refresh = () => { params.keep = keep.checked; keepRow.hidden = !canKeep(); lines.update(change()); offerShown(); };
    keep.addEventListener('change', refresh);
    const pick = segmented('Use as', params.part, (next) => { params.part = next; if (next !== 'original') keep.checked = false; refresh(); });
    const error = el('p', 'se-error');
    error.setAttribute('role', 'alert');
    const submit = primary('Add audio file', async () => {
        if (adding) return;
        const { part } = params;
        const alternate = change().alternate;
        adding = true;
        submit.disabled = true;
        submit.textContent = 'Adding…';
        error.textContent = '';
        chrome();
        if (!alternate) { useOriginal(); switchRealAudioSlot(part); }
        const out = await addAudioFile(chosen, { part, alternate });
        adding = false;
        if (!out.meta) {
            error.textContent = out.error;
            submit.disabled = false;
            submit.textContent = 'Add audio file';
            chrome();
            return;
        }
        if (part === 'original' && !alternate && await canSplit(out.meta.id)) {
            stack = [{ view: 'home' }];
            show({ view: 'split', file: out.meta, offer: true });
            return;
        }
        if (alternate) close('Added as another version');
        else added(`Added to ${SLOT_NAME[part]}`);
    });
    wrap.append(heading('Use as'), pick, keepRow, offer, lines.node);
    if (isJamHosting()) wrap.append(note("In a Jam session, guests do not hear an audio file. They follow the host's video or the synth."));
    wrap.append(error, actions(submit));
    offerShown();
    return 'Audio file';
}

function stemsView(wrap) {
    const splitPart = el('div');
    wrap.append(splitPart);
    const newError = el('p', 'se-error');
    newError.setAttribute('role', 'alert');
    const splitNew = ([file]) => {
        if (adding) return;
        adding = true;
        chrome();
        newError.textContent = `Adding ${file.name}…`;
        useOriginal();
        switchRealAudioSlot('original');
        addAudioFile(file, { part: 'original' }).then(async (out) => {
            adding = false;
            chrome();
            if (!out.meta) { newError.textContent = out.error; return; }
            if (await canSplit(out.meta.id)) go({ view: 'split', file: out.meta, offer: true });
            else added('Added to Full band');
        });
    };
    (async () => {
        if (!await splitStatus() || isPathKey(getSongKey())) return;
        const entries = fileEntries().filter((e) => !e.stems);
        const able = [];
        for (const e of entries) if (await canSplit(e.file.id)) able.push(e);
        splitPart.append(heading('Split a full band recording'));
        for (const e of able) splitPart.append(row(e.title, e.detail, () => go({ view: 'split', file: { id: e.file.id, name: e.file.name } })));
        splitPart.append(row('Choose a new audio file', 'It is added to Full band, then split', () => pickFiles(STEM_FILE_TYPES, false, splitNew)), newError);
    })();
    wrap.append(heading('Already have stems?'),
        row('Add stem files', 'A file for each instrument', () => pickFiles(STEM_FILE_TYPES, true, (files) => go({ view: 'stemFiles', files }))),
        preview('With stems', { type: 'stems', stems: [] }).node);
    return 'Add stems';
}

function stemFilesView(wrap, { files }) {
    const lines = preview('After adding', { type: 'stems', stems: [] });
    renderAddStems(wrap, files, {
        preview: [lines.node],
        onRows: (rows) => lines.update({ type: 'stems', stems: rows.map((r) => ({ instrument: r.instrument })) }),
        onCancel: back,
        onDone: () => { useOriginal(); close(); offerMapping('Stems added', { onlyIfUnmapped: true }); }
    });
    return 'Stem files';
}

function splitView(wrap, { file, offer }) {
    if (offer) wrap.append(note(`${file.name} is added to Full band.`));
    const inner = el('div', 'se-view');
    wrap.append(inner);
    renderSplit(inner, file, {
        preview: [preview(offer ? 'If you split it' : 'After splitting', { type: 'stems', stems: [] }).node],
        cancelText: offer ? 'Not now' : 'Cancel',
        onCancel: () => (offer ? added('Added to Full band') : back()),
        onDone: () => { useOriginal(); close(); },
        onRunning: chrome
    });
    return offer ? 'Make stems?' : 'Split into stems';
}

function midiView(wrap) {
    const state = midiLinkState();
    if (!state) return null;
    if (state.linked) wrap.append(fact(state.name || 'Linked MIDI file', 'MIDI file'));
    wrap.append(note(state.staff
        ? "The synth plays the notes in this file and follows the tab's bars."
        : 'The synth plays the notes in this file. It is not mapped to the tab.'));
    if (!state.kept) wrap.append(note('This tab is not in your library, so the link lasts until it is closed.'));
    const again = () => { if (isOpen() && current?.view === 'midi') show(current, 'none'); };
    if (state.linked) {
        let armed = false;
        const remove = button('se-danger', 'Remove this MIDI file', async () => {
            if (!armed) { armed = true; remove.textContent = 'Press again to remove it'; return; }
            await unlinkMidiFile();
            again();
        });
        wrap.append(heading('Danger zone'), remove);
    }
    wrap.append(actions(primary(state.linked ? 'Choose another MIDI file' : 'Choose MIDI file', async () => { await linkMidiFile(); again(); })));
    return 'MIDI file';
}

function dangerRemove(label, count, remove) {
    let armed = false;
    const b = button('se-danger', label, async () => {
        // Something with map points takes a second press: it would delete them
        if (count > 0 && !armed) { armed = true; b.textContent = `Delete ${count} map points too?`; return; }
        b.disabled = true;
        await remove();
        home();
    });
    return [heading('Danger zone'), b];
}

function detailView(wrap, params) {
    const { kind, id, part } = params;
    if (kind === 'missing') {
        const media = missingFiles().find((m) => m.audioId === id);
        if (!media) return null;
        wrap.append(note('This recording is not on this device. Choose the same file to use its map points.'),
            actions(primary('Choose the file again', () => startRelink(media))));
        return media.name || 'Audio file';
    }
    const moveTo = (move) => [heading('Listed under'), segmented('Listed under', part, async (next) => {
        if (next === params.part) return;
        await move(params.part, next);
        params.part = next;
        showToast(`Moved to ${SLOT_NAME[next]}`, 'success');
        if (current === params) show(params, 'none');
    }), note('Moving keeps the map points.')];

    if (kind === 'video') {
        const v = partVideos(part).find((c) => c.videoId === id);
        if (!v) return null;
        wrap.append(note(v.detail), ...moveTo((from, to) => moveVideoChoice(id, from, to)));
        const count = pathVideoSharesRecording(getSongKey(), id) ? 0 : (v.count || 0);
        wrap.append(...dangerRemove(`Remove from ${SLOT_NAME[part]}`, count, () => removeVideoChoice(id, params.part)));
        return v.title;
    }

    const entry = (kind === 'loose' ? looseStemEntries() : fileEntries()).find((e) => e.file.id === id);
    if (!entry) return null;
    wrap.append(note(entry.detail));
    if (kind === 'file' && !entry.stems) {
        wrap.append(...moveTo(async (from, to) => moveFile(id, to)));
        const slot = el('div');
        wrap.append(slot);
        canSplit(id).then((able) => {
            if (able) slot.append(row('Split into stems', 'Guitar, bass, drums, keys and vocals', () => go({ view: 'split', file: { id, name: entry.file.name } }), 'All three modes'));
        });
    }
    wrap.append(...dangerRemove('Remove this file', entry.count, () => removeFile(id)));
    return entry.title;
}

const VIEWS = { home: homeView, type: typeView, video: videoView, file: fileView, stems: stemsView, stemFiles: stemFilesView, split: splitView, midi: midiView, detail: detailView };

// --- Wiring ------------------------------------------------------------------------------------------------------------

export function initSoundEdit() {
    const modal = $(MODAL);
    if (!modal) return;
    $('editSoundsBtn')?.addEventListener('click', () => openSoundEdit());
    window.addEventListener(EDIT_SOUNDS_EVENT, (e) => openSoundEdit(e.detail));

    const dismiss = () => {
        if (adding || stemsBusy()) return;
        cancelSplit();
        close();
    };
    $('soundEditBackBtn').addEventListener('click', back);
    $(`${MODAL}CloseBtn`).addEventListener('click', dismiss);
    // A stray press outside, or Escape, never stops work under way
    modal.addEventListener('click', (e) => { if (e.target === modal && !locked()) close(); });
    // Ahead of the app's own Escape, which presses the close button: Escape goes back a view, and never stops work under way
    window.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !isOpen()) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (locked()) return;
        if (stack.length) back(); else close();
    }, true);

    // The lists follow what changes while the dialog is open (a title arrives, a missing file is chosen again)
    let queued = false;
    const refresh = () => {
        if (queued || !isOpen() || locked()) return;
        queued = true;
        requestAnimationFrame(() => {
            queued = false;
            if (!isOpen() || locked()) return;
            if (current.view === 'home' || (current.view === 'detail' && current.kind === 'missing')) {
                const top = $('soundEditBody').scrollTop;
                show(current, 'none');
                $('soundEditBody').scrollTop = top;
            }
        });
    };
    [SYNC_CHANGED_EVENT, AUDIO_FILES_CHANGED_EVENT, VIDEO_LIST_CHANGED_EVENT].forEach((evt) => window.addEventListener(evt, refresh));
    // Another song is another set of sounds
    window.addEventListener('majestictab:file-loaded', () => { if (isOpen() && getSongKey() !== songAtOpen) { cancelSplit(); close(); } });

    // Phones: the dialog rises from the bottom, and stays above the keyboard
    const viewport = window.visualViewport;
    const lift = () => {
        const covered = isOpen() ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
        modal.style.setProperty('--se-keyboard', `${Math.round(covered)}px`);
    };
    viewport?.addEventListener('resize', lift);
    viewport?.addEventListener('scroll', lift);
}
