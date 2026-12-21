// audioSync/soundEdit.js
// "Edit sounds": the one place that changes what Full band, Backing, Solo and the Synth have. The Sound panel chooses what
// plays and mixes it; adding, moving, removing, splitting and relinking happen here.
//
// One dialog (#soundEditModal) with views and one back control. A view is `{ view, ...params }`; `open` starts at one and
// the views below it are a stack. Each view draws into its own wrapper, so a late answer for a view that was left has
// nowhere to land. The adds themselves stay where they were: soundPlayer.js (videos), audioFilePlayer.js (files),
// addStems.js (stem files), splitSheet.js (split) and classtab/midiSynth.js (MIDI). serviceAudio.js gets the song's audio
// from a search provider that has it.
//
// Others ask for it with a `majestictab:edit-sounds` event (`detail` is a view): an empty part, a missing file, or `{ view: 'step',
// part }` from the dock's part buttons and vocals toggle when nothing can play that part (the Sound panel's next step).

import { openModal, closeModal } from '../gpProcessor/mixerPanel.js';
import { pauseSynthPlayer, clearSynthHighlights } from '../gpProcessor/gpPlayer.js';
import { setActiveAudioMode } from '../utils/navigationUtils.js';
import { showToast } from '../utils/toast.js';
import { READ_ONLY_CLASS } from '../webReadOnly.js';
import { offerMapping, openMapping } from './mapRow.js';
import { isShown } from '../utils/readerPanels.js';
import { getInstrumentMode } from '../utils/tuningUtils.js';
import { addVideo, extractVideoId, partVideos, moveVideoChoice, removeVideoChoice, VIDEO_LIST_CHANGED_EVENT } from '../soundPlayer.js';
import { getSongKey, getDefaultQuery } from '../songState.js';
import { pathVideoSharesRecording } from '../folderLibraryPlayer.js';
import { switchRealAudioSlot, slotSelection, hasEmbeddedAudio, embeddedMix } from './realAudioController.js';
import { addAudioFile, fileEntries, filesForPart, looseStemEntries, missingFiles, moveFile, removeFile, startRelink } from './audioFilePlayer.js';
import { renderAddStems, stemsBusy, STEM_FILE_TYPES } from './addStems.js';
import { renderSplit, canSplit, splitRunning, cancelSplit } from './splitSheet.js';
import { splitStatus, splittable } from './stemSplit.js';
import { midiLinkState, linkMidiFile, unlinkMidiFile } from '../classtab/midiSynth.js';
import { previewLines, stemPartTexts, synthNote, NOTHING } from './soundPreview.js';
import { synthCovers } from '../utils/soundSwitch.js';
import { SLOTS, slotName } from './slots.js';
import { SYNC_CHANGED_EVENT, loadStoredRecord, setMapAside } from './syncStore.js';
import { autoMap, canAutoMap } from './autoMap.js';
import { AUDIO_FILES_CHANGED_EVENT } from './audioBackup.js';
import { isJamHosting } from './jamBridge.js';
import { findAudioService, requestAudio, copyVideoMap } from './serviceAudio.js';
import { matchDetail } from '../urlImport/chooseMatch.js';
import { openAudioSearch, openInBrowser } from '../webSearch.js';
import { checkAudioFit, videoLink } from './needsAudio.js';
import { makeProvenance } from '../provenance.js';

export const EDIT_SOUNDS_EVENT = 'majestictab:edit-sounds';

const MODAL = 'soundEditModal';
const EMBEDDED_TITLE = 'Song audio';
const EMBEDDED_DETAIL = 'From the Guitar Pro file';
// The audio in the Guitar Pro file has no name of its own, so a sentence does not quote one
const sourceName = (entry) => (entry.file.embedded ? 'the song’s audio' : `“${entry.title}”`);
const $ = (id) => document.getElementById(id);

let stack = [];       // views under the current one
let current = null;
let adding = false;   // a file is being saved: the dialog stays until it is done
let songAtOpen = '';
let mapping = null;   // { controller } while an added recording is mapped
let splitHere = false; // this build can split (asked once, ahead of the first view, so nothing moves in late)
let service = null;   // the search provider that gets a song's audio, or null (askService)
let fetching = null;  // { controller } while the service is asked
let looking = false;  // for a service

const isOpen = () => $(MODAL)?.classList.contains('show') && !$(MODAL).classList.contains('is-closing');
const locked = () => adding || stemsBusy() || splitRunning() || Boolean(mapping) || Boolean(fetching);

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

/** A row that leads somewhere: a title and a second line. */
function row(title, sub, onClick) {
    const b = button('se-row', null, onClick);
    const t = el('span', 'se-row-text');
    t.append(el('span', 'se-row-title', title));
    if (sub) t.append(el('span', 'se-row-sub', sub));
    const chev = el('i', 'bi-chevron-right se-chev');
    chev.setAttribute('aria-hidden', 'true');
    b.append(t, chev);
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
        const b = button('btn', nameOf(part), () => {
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

let activePicker = null;

function pickFiles(accept, multiple, onFiles) {
    activePicker?.remove();
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.hidden = true;
    activePicker = input;
    const cleanup = () => {
        if (activePicker === input) activePicker = null;
        input.remove();
    };
    input.addEventListener('change', () => {
        const files = [...(input.files || [])];
        cleanup();
        if (files.length) onFiles(files);
    });
    input.addEventListener('cancel', cleanup);
    document.body.appendChild(input);
    input.click();
}

// --- From one audio file: map it to the tab, then split it, in that order ---------------------------------------------

const canSplitSong = () => splitHere;
/** Only a Guitar Pro score has the notes a recording is mapped against. */
const canMapSong = () => document.body.classList.contains('gp-file-active') && canAutoMap({ kind: 'local', audioId: 'any' });
const mediaOf = (file) => ({ kind: 'local', audioId: file.id, name: file.name, durationMs: file.durationMs ?? null, fingerprint: file.fingerprint });
// A map turned off counts: the person chose that, so nothing maps the file again unasked
const needsMap = (file) => canMapSong() && !loadStoredRecord(getSongKey(), mediaOf(file))?.points?.length;

/** The Full band recording the first view's offer is about, a set of stems included: the one Full band plays, or null. */
function fullBandEntry(include = () => true) {
    const sel = slotSelection('original');
    const able = fileEntries({ include: filesForPart('original', sel), slot: 'original' }).filter(include);
    return able.find((e) => e.file.id === sel?.audioId) || able[0] || null;
}

const unsplitFile = () => fullBandEntry((e) => !e.stems && splittable(getSongKey(), e.file.id));

/**
 * What there is to split: a file under Full band, else the audio in the Guitar Pro file while the song has no stems.
 * `{ file, title }` or null.
 */
function unsplitSource() {
    const entry = unsplitFile();
    if (entry) return entry;
    const mix = stemSets().length ? null : embeddedMix();
    return mix && { file: mix, title: EMBEDDED_TITLE };
}

const goSplit = (entry) => go({ view: 'split', file: entry.file });
const goMap = (file) => go({ view: 'map', file });

/** What follows a recording that is now under Full band: mapping it where it needs it, then the offer to split it. */
function afterAdd(file) {
    stack = [{ view: 'home' }];
    if (needsMap(file)) show({ view: 'map', file });
    else offerSplit(file);
}

/** Offers the split where this file can be split, else closes. `mapped` says how mapping went, when it just ran. */
async function offerSplit(file, mapped = null) {
    if (await canSplit(file.id)) {
        stack = [{ view: 'home' }];
        show({ view: 'split', file, offer: true, mapped });
    } else added(mapped?.text || 'Added to Full band');
}

/** The video Full band has, or null: the one it plays, else the first it lists. */
function songVideo() {
    const sel = slotSelection('original');
    return sel?.kind === 'youtube' ? sel.videoId : partVideos('original')[0]?.videoId || null;
}

/**
 * Gives the new audio the map of the video it stands in for. A length that does not fit the map is told, never refused:
 * a slightly different cut still maps well and the sync editor can nudge it.
 */
function carryVideoMap(videoId, meta) {
    const map = videoId ? loadStoredRecord(songAtOpen, { kind: 'youtube', videoId }) : null;
    if (!copyVideoMap(songAtOpen, videoId, mediaOf(meta))) return false;
    const lastPointMs = map?.points?.[map.points.length - 1]?.timeMs;
    const fit = lastPointMs ? checkAudioFit(meta.durationMs, { lastPointMs }) : null;
    if (fit?.warning) showToast(`${fit.warning} Check the sync and adjust it if it is off.`, 'info', 8000);
    return true;
}

/** The step's way to the song's video in the browser, to see which version the map was made on. */
const videoExtra = () => (songVideo() ? [['Open the video', () => openInBrowser(videoLink(songVideo()))]] : []);

/**
 * Adds `file` to Full band and carries on from there; `say` shows what is happening, or why it failed. The map of
 * `videoId` (else of the song's video) is copied to the file, so it is not mapped again.
 */
async function addAndPrepare(file, say, onFail = null, videoId = null) {
    if (adding) return;
    const video = videoId || songVideo();   // asked before the file takes the video's place
    adding = true;
    chrome();
    say(`Adding ${file.name}…`);
    useOriginal();
    switchRealAudioSlot('original');
    const out = await addAudioFile(file, { part: 'original' });
    adding = false;
    chrome();
    if (!out.meta) { say(out.error); onFail?.(); return; }
    if (getSongKey() !== songAtOpen) return;
    carryVideoMap(video, out.meta);
    if (isOpen()) afterAdd(out.meta);
}

const errorLine = () => {
    const line = el('p', 'se-error');
    line.setAttribute('role', 'alert');
    return line;
};

const chooseSong = (line) => pickFiles(STEM_FILE_TYPES, false, ([file]) => addAndPrepare(file, (text) => { line.textContent = text; }));
const chooseStemFiles = () => pickFiles(STEM_FILE_TYPES, true, (files) => go({ view: 'stemFiles', files }));

const nameOf = (part) => slotName(part, getInstrumentMode());

/** What choosing an audio file of the song leads to here. */
function songAudioPromise() {
    if (canMapSong()) return canSplitSong() ? 'It is mapped to the tab and split into stems.' : 'It is mapped to the tab automatically.';
    return `Then split it into stems for backing and ${getInstrumentMode() === 'bass' ? 'bass' : 'guitar'} tracks.`;
}

const hasNoAudio = () => !hasEmbeddedAudio() && !fileEntries().length && !missingFiles().length;
const searchWeb = (part = 'original') => openAudioSearch(getDefaultQuery(part), { hasAudio: Boolean(service) });

/** Getting the audio from the service: `{ title, text, label, run, view }`, or null when no provider has audio. */
function serviceStep() {
    if (!service) return null;
    const videoId = songVideo();
    const title = videoId ? 'Get the video’s audio' : 'Get the song’s audio';
    const lead = videoId ? `${service.name} fetches the audio of this song’s video.` : `Find it with ${service.name}, or paste a video link.`;
    const view = videoId ? { view: 'get', videoId } : { view: 'get' };
    const mapped = videoId && loadStoredRecord(getSongKey(), { kind: 'youtube', videoId })?.points?.length;
    const then = mapped ? 'The video’s mapping is copied to it.' : canMapSong() || canSplitSong() ? songAudioPromise() : '';
    return { title, label: title, view, text: [lead, then].filter(Boolean).join(' ') };
}

/** The next step towards a mapped recording in stems, or null when there is none: `{ title, text, label, run, extra }`. */
function nextStep(error) {
    const full = fullBandEntry();
    // The audio in the Guitar Pro file is already the song's recording, with its own map: only the split is left
    if (!full && !hasEmbeddedAudio()) {
        if (!hasNoAudio()) return null;
        const choose = () => chooseSong(error);
        const get = serviceStep();
        if (get) return { ...get, run: () => go({ ...get.view }), extra: [['Choose audio file', choose], ...videoExtra()] };
        if (!(canMapSong() || canSplitSong())) return null;
        const extra = [['Search the web', () => searchWeb()]];
        if (!songVideo()) extra.push(['Paste a video link', () => go({ view: 'video', part: 'original' })]);
        extra.push(...videoExtra());
        return { title: 'Add the song’s audio', text: songAudioPromise(), label: 'Choose audio file', run: choose, extra };
    }
    return mapStep() || splitStep();
}

/** The offer to map the Full band recording to the open Guitar Pro tab: `{ title, text, label, run, file }`, or null. */
function mapStep() {
    const full = fullBandEntry();
    if (!full || !needsMap(full.file)) return null;
    return { title: 'Map your recording to the tab', text: `The cursor then follows “${full.title}”.`, label: 'Map automatically', run: () => goMap(full.file), file: full.file };
}

/** The offer to split what the song has, while it has no stems: `{ title, text, label, run, file }`, or null. */
function splitStep() {
    const entry = canSplitSong() && !stemSets().length ? unsplitSource() : null;
    if (!entry) return null;
    return { title: 'Split your recording into stems', text: `Makes Full band, Backing and ${nameOf('solo')} from ${sourceName(entry)}.`, label: 'Split into stems', run: () => goSplit(entry), file: entry.file };
}

/** The top of the first view while a step is left: the dialog's one primary action. */
function promo(step, error) {
    const box = el('div', 'se-promo');
    box.append(el('h3', 'se-promo-title', step.title), el('p', 'se-promo-text', step.text), primary(step.label, step.run));
    for (const [label, run] of step.extra || []) box.append(button('se-add', label, run));
    if (!stemSets().length) box.append(button('se-add', 'I already have stem files', chooseStemFiles));
    box.append(error);
    return box;
}

/**
 * The same way in from the Sound panel: getting or adding the song's audio while it has none that could be mapped or
 * split (a video cannot be), mapping an unmapped Full band recording, then splitting what it has.
 * `{ label, text, run }`, or null.
 */
function panelStep() {
    if (!getSongKey()) return null;
    if (hasNoAudio()) {
        const get = serviceStep();
        if (get) return { ...get, run: () => openSoundEdit({ ...get.view }) };
        return canMapSong() || canSplitSong() ? { label: 'Add the song’s audio', text: songAudioPromise(), run: () => openSoundEdit() } : null;
    }
    const map = mapStep();
    if (map) return { ...map, run: () => openSoundEdit({ view: 'map', file: map.file }) };
    const split = splitStep();
    return split && { ...split, run: () => openSoundEdit({ view: 'split', file: split.file }) };
}

function showSongAudioOffer() {
    const offer = $('songAudioOffer');
    if (!offer) return;
    const step = panelStep();
    if (step) {
        $('songAudioBtn').textContent = step.label;
        $('songAudioHint').textContent = step.text;
    }
    if (offer.hidden === Boolean(step)) offer.hidden = !step;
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
        const lines = previewLines(currentTexts(), next, getInstrumentMode());
        // A mark on every line says nothing: it is for telling the changed ones from the rest
        const mark = lines.some((line) => !line.changes);
        for (const line of lines) {
            const r = el('div', line.changes ? 'se-line is-new' : 'se-line');
            r.append(el('span', 'se-line-part', nameOf(line.part)), el('span', 'se-line-text', line.text), el('span', 'se-line-mark', mark && line.changes ? 'Changes' : ''));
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
    // Web access with changes off (webReadOnly.js): this dialog only changes recordings
    if (document.documentElement.classList.contains(READ_ONLY_CLASS)) {
        showToast('Changes are off. Turn on Allow changes on the computer.', 'info');
        return;
    }
    songAtOpen = getSongKey();
    stack = target.view === 'home' ? [] : [{ view: 'home' }];
    current = target;
    // The dialog is up at once, as the answer to the tap; what goes in it is drawn after it has painted, so a slow view or a busy
    // device never holds the tap back
    $('soundEditBody').replaceChildren();
    openModal(MODAL);
    requestAnimationFrame(() => setTimeout(() => {
        if (!isOpen() || current !== target || songAtOpen !== getSongKey()) return;
        show(target);
        askSplit();
        askService({ always: true });
    }, 0));
}

/**
 * Looks for a provider that gets audio, and redraws what depends on it if the answer changed. Asked when this dialog
 * opens, and when the Sound panel opens while the song has no audio, so nothing is requested otherwise.
 */
function askService({ always = false } = {}) {
    if (looking || !getSongKey() || (!always && !hasNoAudio())) return;
    looking = true;
    findAudioService().then((found) => {
        const changed = found?.name !== service?.name;
        service = found;
        if (!changed) return;
        showSongAudioOffer();
        if (isOpen() && !locked() && ['home', 'type'].includes(current?.view)) show(current, 'none');
    }).catch((e) => console.warn('[Service audio] could not look for a service:', e))
        .finally(() => { looking = false; });
}

/** Learns whether this build can split, and redraws a view that depends on it if the answer is new. */
function askSplit() {
    splitStatus().then((info) => {
        if (Boolean(info) === splitHere) return;
        splitHere = Boolean(info);
        showSongAudioOffer();
        if (isOpen() && !locked() && ['home', 'type'].includes(current?.view)) show(current, 'none');
    });
}

/** The Original becomes the sound: what is added here is heard there. */
function useOriginal() {
    if ($('ytToggleBtn')?.classList.contains('active-audio-mode')) return;
    pauseSynthPlayer();
    clearSynthHighlights();
    setActiveAudioMode('original');
}

// --- Views. Each draws into `wrap` and returns its title, or null when what it shows is gone ----------------------------

const lower = (text) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
const openFile = (id, part) => () => go({ view: 'detail', kind: 'file', id, part });

/** Everything listed under a part: `{ key, title, detail, missing, open }`, `key` matching what slotSelection names. */
function partItems(part) {
    const items = [];
    const add = (key, title, detail, open, missing = false) => items.push({ key, title, detail, open, missing });
    if (part === 'original' && hasEmbeddedAudio()) add('embedded', EMBEDDED_TITLE, EMBEDDED_DETAIL, null);
    const sel = slotSelection(part);
    for (const e of fileEntries({ include: filesForPart(part, sel), slot: part })) {
        if (!e.stems) add(e.file.id, e.title, e.detail, openFile(e.file.id, part));
    }
    if (part === 'original') {
        for (const m of missingFiles()) add(m.audioId, m.name || 'Audio file', 'Not on this device', () => go({ view: 'detail', kind: 'missing', id: m.audioId }), true);
    }
    for (const v of partVideos(part)) add(v.videoId, v.title, v.detail, () => go({ view: 'detail', kind: 'video', id: v.videoId, part }));
    for (const set of stemSets()) {
        const text = stemPartTexts(set.stems, getInstrumentMode())[part];
        if (!text.startsWith('Not offered')) add(set.file.id, `Stems: ${lower(text)}`, set.title, openFile(set.file.id, 'original'));
    }
    return items;
}

/** A part on the first view: its name, what it plays, and how many more it lists. Empty, it goes straight to adding. */
function partRow(part) {
    const items = partItems(part);
    const sel = slotSelection(part);
    const key = sel && (sel.kind === 'embedded' ? 'embedded' : sel.kind === 'youtube' ? sel.videoId : sel.audioId);
    const playing = items.find((i) => i.key === key) || items.find((i) => !i.missing) || items[0];
    const rest = items.filter((i) => i !== playing);
    const missing = items.filter((i) => i.missing).length;
    const more = [];
    if (rest.length) more.push(`${rest.length} other${rest.length === 1 ? '' : 's'}`);
    if (playing?.missing) more.push('Not on this device');
    else if (missing) more.push(`${missing} not on this device`);
    const set = playing && stemSets().find((s) => s.file.id === playing.key);
    const title = !playing ? NOTHING : set ? `From stems: ${lower(stemPartTexts(set.stems, getInstrumentMode())[part])}` : playing.title;
    const b = row(title, more.join(' · '), () => go(items.length ? { view: 'part', part } : { view: 'type', part }));
    b.classList.add('se-part');
    if (!items.length) b.classList.add('is-empty');
    b.prepend(el('span', 'se-part-name', nameOf(part)));
    return b;
}

function homeView(wrap) {
    wrap.classList.add('se-list');
    const sets = stemSets();
    const error = errorLine();
    const step = nextStep(error);
    // With no stems the step stands in for their group; with stems it sits above it
    const promote = Boolean(step) && !sets.length;
    if (step) wrap.append(promo(step, error));
    if (!promote) {
        wrap.append(heading('All three at once'));
        for (const set of sets) wrap.append(row(set.title, set.detail, openFile(set.file.id, 'original')));
        wrap.append(row('Add stems', canSplitSong() ? 'Split a full band recording, or add your own stem files' : 'A file for each instrument', () => go({ view: 'stems' })));
    }

    wrap.append(heading(promote ? 'Or add one at a time' : 'One at a time'), ...SLOTS.map(partRow));
    const covered = synthNote(SLOTS.filter((part) => !partItems(part).length && synthCovers(part)), getInstrumentMode());
    if (covered) wrap.append(note(covered));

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

function partView(wrap, { part }) {
    const items = partItems(part);
    for (const i of items) wrap.append(i.open ? row(i.title, i.detail, i.open) : fact(i.title, i.detail));
    if (!items.length) wrap.append(note(NOTHING));
    wrap.append(button('se-add', `Add to ${nameOf(part)}`, () => go({ view: 'type', part })));
    return nameOf(part);
}

function typeView(wrap, { part }) {
    wrap.append(heading('What do you have?'));
    const splits = canSplitSong();
    const file = row('Audio file', part === 'original' && (splits || canMapSong()) ? `The full song. ${songAudioPromise()}` : 'One recording on this device',
        () => go({ view: 'file', part }));
    const error = errorLine();
    // Where a split can be had it leads: the full song first under Full band, and splitting it under Backing and Solo
    if (splits && part === 'original') wrap.append(file);
    else if (splits && !stemSets().length) {
        const entry = unsplitSource();
        wrap.append(row('Split a full band recording', entry ? `Makes Backing and ${nameOf('solo')} from ${sourceName(entry)}` : 'Choose an audio file of the song, then split it',
            () => (entry ? goSplit(entry) : chooseSong(error))), file, error);
    } else wrap.append(file);
    // The person's providers, whatever the song already has: one that returns the audio, then a web search
    if (service) wrap.append(row(`Get from ${service.name}`, 'Search, or paste a video link', () => go({ view: 'get', part })));
    wrap.append(row('Search the web', 'Download a file in your browser', () => searchWeb(part)));
    return `Add to ${nameOf(part)}`;
}

function videoView(wrap, params) {
    let part = params.part;
    const input = el('input', 'form-control se-field');
    input.type = 'text';
    input.id = 'soundEditVideoInput';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = params.draft ?? '';
    const label = el('label', 'se-heading', 'Video link');
    label.htmlFor = input.id;
    const external = el('a', 'btn rec-text-btn');
    external.target = '_blank';
    external.rel = 'noopener noreferrer';
    const lines = preview('After adding', { type: 'video', part });
    const submit = primary('Add video', () => {
        const text = input.value.trim();
        if (!extractVideoId(text)) return;
        close();
        useOriginal();
        switchRealAudioSlot(part);
        addVideo(text);
        offerMapping('Video added', { onlyIfUnmapped: true });
    });
    function sync() {
        const id = extractVideoId(input.value.trim());
        params.draft = input.value;
        submit.disabled = !id;
        external.textContent = id ? 'Open on YouTube' : 'Search on YouTube';
        external.href = id ? `https://www.youtube.com/watch?v=${id}` : `https://www.youtube.com/results?search_query=${encodeURIComponent(getDefaultQuery(part))}`;
    }
    input.addEventListener('input', sync);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit.click(); } });
    const pick = segmented('Use as', part, (next) => {
        part = params.part = next;
        lines.update({ type: 'video', part });
        sync();
    });
    const links = el('div', 'se-links');
    links.append(external);
    wrap.append(heading('Use as'), pick, label, input, links, lines.node, actions(submit));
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
        if (params.part === 'original' && (canMapSong() || canSplitSong())) wrap.append(note(songAudioPromise()));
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
    const offer = note('');
    const offerShown = () => {
        offer.textContent = songAudioPromise();
        offer.hidden = params.part !== 'original' || keep.checked || !(canMapSong() || canSplitSong());
    };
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
        if (part === 'original' && !alternate) { afterAdd(out.meta); return; }
        if (alternate) close('Added as another version');
        else added(`Added to ${nameOf(part)}`);
    });
    wrap.append(heading('Use as'), pick, keepRow, offer, lines.node);
    if (isJamHosting()) wrap.append(note("In a Jam session, guests do not hear an audio file. They follow the synth."));
    wrap.append(error, actions(submit));
    offerShown();
    return 'Audio file';
}

function stemsView(wrap) {
    const splitPart = el('div');
    wrap.append(splitPart);
    const newError = errorLine();
    (async () => {
        if (!await splitStatus()) return;
        const entries = fileEntries().filter((e) => !e.stems);
        const able = [];
        for (const e of entries) if (await canSplit(e.file.id)) able.push(e);
        splitPart.append(heading('Split a full band recording'));
        const mix = stemSets().length ? null : embeddedMix();
        if (mix) splitPart.append(row(EMBEDDED_TITLE, EMBEDDED_DETAIL, () => go({ view: 'split', file: mix })));
        for (const e of able) splitPart.append(row(e.title, e.detail, () => go({ view: 'split', file: { id: e.file.id, name: e.file.name } })));
        splitPart.append(row('Choose a new audio file', 'It is added to Full band, then split', () => chooseSong(newError)), newError);
    })();
    wrap.append(heading('Already have stems?'),
        row('Add stem files', 'A file for each instrument', chooseStemFiles),
        preview('With stems', { type: 'stems', stems: [] }).node);
    return 'Add stems';
}

function stemFilesView(wrap, { files }) {
    const lines = preview('After adding', { type: 'stems', stems: [] });
    renderAddStems(wrap, files, {
        preview: [lines.node],
        onRows: (rows) => lines.update({ type: 'stems', stems: rows.map((r) => ({ instrument: r.instrument })) }),
        onCancel: back,
        onDone: () => {
            useOriginal();
            const set = fullBandEntry((e) => e.stems);
            if (set && needsMap(set.file)) { stack = [{ view: 'home' }]; show({ view: 'map', file: set.file }); return; }
            close();
            offerMapping('Stems added', { onlyIfUnmapped: true });
        }
    });
    return 'Stem files';
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAP_BARS = 9;
// Where each tick starts before it snaps onto its bar (user units), so they do not all move together
const MAP_OFFSETS = [-14, 12, -10, 16, -12, 9, -15, 11, -8];

/**
 * The picture for mapping: the bars of the score stay still, the ticks of the recording start off the line and snap onto
 * them as the playhead passes. mode: run (loops), failed (ticks left off the line) or done (aligned; `doubtful` of them
 * are left dim and slightly off, picked from a fixed few, since the picture says only how many).
 */
function mapStage(mode, doubtful = 0) {
    const stage = el('div', `split-stage map-stage is-${mode}`);
    stage.setAttribute('aria-hidden', 'true');
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 300 300');
    const add = (parent, tag, attrs) => {
        const e = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
        parent.append(e);
        return e;
    };
    const x = (i) => 10 + i * 35;
    for (let i = 0; i < MAP_BARS; i++) add(svg, 'line', { class: 'map-bar', x1: x(i), x2: x(i), y1: 50, y2: 120 });
    const flagged = new Set([2, 5, 7].slice(0, Math.min(doubtful, 3)));
    for (let i = 0; i < MAP_BARS; i++) {
        const tick = add(svg, 'line', { class: `map-tick${flagged.has(i) ? ' is-doubtful' : ''}`, x1: x(i), x2: x(i), y1: 180, y2: 250 });
        tick.style.setProperty('--i', String(i));
        tick.style.setProperty('--o', `${MAP_OFFSETS[i]}px`);
    }
    if (mode === 'run') {
        const sweep = add(svg, 'g', { class: 'map-sweep' });
        add(sweep, 'line', { class: 'map-playhead', x1: x(0), x2: x(0), y1: 30, y2: 270 });
    }
    stage.append(svg);
    return stage;
}

/** The view of a mapping screen: the picture, a big line and two small ones, and the buttons (the layout of the split's). */
function mapLayout(wrap, stage, big, phase, stay, buttons, small = false) {
    const view = el('div', 'split-view');
    const info = el('div', 'split-info');
    const bigEl = el('div', small ? 'split-percent is-text' : 'split-percent', big);
    const phaseEl = el('p', 'split-phase', phase);
    phaseEl.setAttribute('role', 'status');
    const stayEl = el('p', 'split-stay', stay);
    info.append(bigEl, phaseEl, stayEl);
    const box = el('div', 'se-actions split-actions');
    const row = el('div', 'split-row');
    row.append(...buttons);
    box.append(row);
    view.append(stage, info, box);
    wrap.append(view);
    return { bigEl, phaseEl, stayEl, row };
}

/** Maps a recording as soon as it is shown. Skipping or failing still leads on to the split. */
function mapView(wrap, params) {
    const { file } = params;
    const splits = () => canSplitSong() && splittable(getSongKey(), file.id);
    const onward = () => (splits() ? offerSplit(file) : added('Added to Full band'));
    if (params.error) {
        // The same file fails the same way again, so the other way to a map is offered instead
        mapLayout(wrap, mapStage('failed'), 'Not mapped', params.error, '',
            [button('btn rec-text-btn', 'Tap along', () => { close(); openMapping(); }), primary('Continue', onward)], true);
        return 'Not mapped';
    }
    const skip = button('btn rec-text-btn split-cancel-run', 'Skip mapping', () => { cancelMapping(); onward(); });
    const { bigEl } = mapLayout(wrap, mapStage('run'), '0%', 'Mapping the recording', 'The cursor follows once it is mapped', [skip]);
    cancelMapping();
    const run = mapping = { controller: new AbortController() };
    // After the view is in place: the run reads the score, which holds the page for a moment
    setTimeout(async () => {
        if (mapping !== run) return;
        try {
            const done = await autoMap(getSongKey(), mediaOf(file), {
                signal: run.controller.signal,
                onProgress: (share) => { if (mapping === run) bigEl.textContent = `${Math.round(share * 100)}%`; }
            });
            if (mapping !== run) return;
            mapping = null;
            const result = {
                text: done.unchecked ? 'Mapped, but unsure. Play it, then keep or discard it under Mapping.' : `Mapped ${done.placed} of ${done.total} bars${done.doubtful ? `, ${done.doubtful} worth checking` : ''}`,
                placed: done.placed, total: done.total, doubtful: done.doubtful
            };
            if (splits()) offerSplit(file, result);
            // With bars in doubt the dialog stays, so turning the map off is offered when the result is
            else if (done.doubtful) { stack = [{ view: 'home' }]; show({ view: 'mapped', file, result }); }
            else added(result.text);
        } catch (e) {
            if (mapping !== run) return;
            mapping = null;
            if (e.name !== 'AbortError') console.warn('[Audio Sync] Automatic mapping failed:', e);
            params.error = e.name === 'AutoMapError' ? e.message : 'Mapping failed.';
            if (current === params) show(params, 'none');
        }
    }, 50);
    return 'Mapping';
}

function cancelMapping() {
    mapping?.controller.abort();
    mapping = null;
}

/** How mapping went: the picture settled, the count of bars, and a way to turn the map off while bars are in doubt. */
function mappedView(wrap, { file, result }) {
    const off = button('btn rec-text-btn', 'Turn map off', () => {
        setMapAside(getSongKey(), mediaOf(file));
        result.text = 'Map turned off. It is kept under Mapping.';
        result.doubtful = 0;
        text.bigEl.textContent = 'Map turned off';
        text.phaseEl.textContent = 'The map is kept under Mapping.';
        off.remove();
    });
    const text = mapLayout(wrap, mapStage('done', result.doubtful), `Mapped ${result.placed} of ${result.total} bars`,
        `${result.doubtful} worth checking`, '', result.doubtful ? [off, primary('Done', () => close())] : [primary('Done', () => close())], true);
    return 'Mapped';
}

function splitView(wrap, { file, offer, mapped }) {
    if (mapped) {
        const line = note(mapped.text);
        line.setAttribute('role', 'status');
        wrap.append(line);
    }
    const inner = el('div', 'se-view');
    wrap.append(inner);
    const title = 'Separate instruments';
    renderSplit(inner, file, {
        cancelText: offer ? 'Not now' : 'Cancel',
        onCancel: () => (offer ? added('Added to Full band') : back()),
        onDone: () => { useOriginal(); close(); },
        onRunning: (on) => { chrome(); retitle(on ? 'Separating instruments' : title); }
    });
    return title;
}

/** Changes the dialog title with a short fade out and in (opacity only; none under reduced motion). */
function retitle(text) {
    const title = $('soundEditTitle');
    if (title.textContent === text) return;
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches || !title.animate) { title.textContent = text; return; }
    const out = title.animate({ opacity: [1, 0] }, { duration: 150, easing: 'ease-out', fill: 'forwards' });
    out.finished.then(() => {
        title.textContent = text;
        out.cancel();   // its fill would keep the title invisible
        title.animate({ opacity: [0, 1] }, { duration: 250, easing: 'ease-out' });
    }).catch(() => { title.textContent = text; });
}

function midiView(wrap) {
    const state = midiLinkState();
    if (!state) return null;
    if (state.linked) wrap.append(fact(state.name || 'Linked MIDI file', 'MIDI file'));
    wrap.append(note(state.staff
        ? "The synth plays the notes in this file and follows the tab's bars."
        : 'The synth plays the notes in this file.'));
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
        back();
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
        showToast(`Moved to ${nameOf(next)}`, 'success');
        if (current === params) show(params, 'none');
    }), note('Moving keeps the map points.')];

    if (kind === 'video') {
        const v = partVideos(part).find((c) => c.videoId === id);
        if (!v) return null;
        // A video is a reference to the recording a map was made on: it opens in the browser, and its audio is added here
        const status = errorLine();
        wrap.append(note(v.detail), row('Open the video', 'In your browser, to see which version it is', () => openInBrowser(videoLink(id))));
        if (service) wrap.append(row('Get the audio', `${service.name} fetches it from this video`, () => go({ view: 'get', videoId: id, part })));
        wrap.append(row('Choose audio file', v.count ? 'The mapping is copied to the file' : 'Add it to Full band',
            () => pickFiles(STEM_FILE_TYPES, false, ([file]) => addAndPrepare(file, (text) => { status.textContent = text; }, null, id))), status,
        ...moveTo((from, to) => moveVideoChoice(id, from, to)));
        const count = pathVideoSharesRecording(getSongKey(), id) ? 0 : (v.count || 0);
        wrap.append(...dangerRemove(`Remove from ${nameOf(part)}`, count, () => removeVideoChoice(id, params.part)));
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
            if (able) slot.append(row('Split into stems', 'Guitar, bass, drums, keys and vocals, for all three', () => go({ view: 'split', file: { id, name: entry.file.name } })));
        });
    }
    wrap.append(...dangerRemove('Remove this file', entry.count, () => removeFile(id)));
    return entry.title;
}

/**
 * A fetched file for Backing or Solo: added to that part, with the map of the video it came from. Full band goes through
 * addAndPrepare.
 */
async function addFetched(file, part, say, onFail, videoId) {
    if (adding) return;
    adding = true;
    chrome();
    say(`Adding ${file.name}…`);
    useOriginal();
    switchRealAudioSlot(part);
    const out = await addAudioFile(file, { part });
    adding = false;
    chrome();
    if (!out.meta) { say(out.error); onFail(); return; }
    if (getSongKey() !== songAtOpen) return;
    carryVideoMap(videoId, out.meta);
    if (isOpen()) added(`Added to ${nameOf(part)}`);
}

/**
 * Audio from the service, for `params.part` (Full band when unset). With a video (`videoId`) it is fetched at once; else a field takes search text or a
 * video link, and the matches are rows. `params` keeps the text, the matches, the choice and why it failed.
 */
function getView(wrap, params) {
    const part = params.part || 'original';
    const title = params.videoId ? 'Get the video’s audio'
        : part === 'original' ? 'Get the song’s audio' : `Get audio for ${nameOf(part)}`;
    const chooseFile = () => (part === 'original' ? chooseSong(error) : go({ view: 'file', part }));
    if (params.run) { fetchAudio(wrap, params); return title; }
    if (!service) return null;
    const start = (run) => { params.run = run; params.error = ''; show(params, 'none'); };
    const error = errorLine();
    error.textContent = params.error || '';
    if (params.videoId) {
        const choose = button('se-add', 'Choose audio file', chooseFile);
        const web = button('se-add', 'Search the web', () => searchWeb(part));
        const watch = `https://www.youtube.com/watch?v=${params.videoId}`;
        const run = { address: watch, videoId: params.videoId, name: 'The song’s video' };
        // Asked at once the first time; after a failure or Cancel it waits to be asked
        if (!params.asked) { params.asked = true; params.run = run; fetchAudio(wrap, params); return title; }
        wrap.append(fact(run.name, 'The song’s video'), error, choose, web, actions(primary('Try again', () => start(run))));
        return title;
    }

    const input = el('input', 'form-control se-field');
    input.type = 'text';
    input.id = 'soundEditAudioInput';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = params.draft ?? getDefaultQuery(part);
    const label = el('label', 'se-heading', `Search ${service.name}, or paste a YouTube link`);
    label.htmlFor = input.id;
    const submit = primary('Search', () => {
        const text = input.value.trim();
        if (!text) return;
        const id = extractVideoId(text);
        params.matches = null;
        start({ address: id ? `https://www.youtube.com/watch?v=${id}` : text, videoId: id, name: text });
    });
    const sync = () => {
        params.draft = input.value;
        submit.textContent = extractVideoId(input.value.trim()) ? 'Get audio' : 'Search';
        submit.disabled = !input.value.trim();
    };
    input.addEventListener('input', sync);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit.click(); } });
    // Two sections: the service's button stays with its field, the other ways in are below
    wrap.classList.add('se-list');
    const search = el('div', 'se-submit');
    search.append(submit);
    wrap.append(label, input, search, error);
    if (params.matches) {
        wrap.append(heading('Matches'), ...params.matches.map((m) => row(m.label, matchDetail(m),
            () => start({ address: m.address, videoId: extractVideoId(m.value), name: m.label }))));
    }
    wrap.append(heading('Or add it another way'),
        row('Choose audio file', 'From this device', chooseFile),
        row('Search the web', 'Download a file in your browser', () => searchWeb(part)));
    // A service that did not answer leaves a video link too
    if (params.error) wrap.append(row('Paste a video link', 'Add it as a video', () => go({ view: 'video', part })));
    sync();
    return title;
}

/** Asks the service and shows how far it is, with Cancel. A file is added; matches or a failure go back to the form. */
function fetchAudio(wrap, params) {
    const { address, videoId, name } = params.run;
    const part = params.part || 'original';
    const box = el('div', 'se-progress');
    const label = el('span', 'job-progress-label', 'Asking the service');
    label.setAttribute('aria-live', 'polite');
    const percent = el('span', 'job-progress-percent');
    const head = el('div', 'job-progress-head');
    head.append(label, percent);
    const bar = el('div', 'job-progress-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', 'Progress');
    bar.dataset.indeterminate = 'true';
    const fill = el('div', 'job-progress-fill');
    bar.append(fill);
    box.append(head, bar);

    cancelFetch();
    const run = fetching = { controller: new AbortController() };
    const stop = button('btn rec-text-btn', 'Cancel', () => { cancelFetch(); params.run = null; show(params, 'none'); });
    wrap.append(fact(name, nameOf(part)), box, actions(stop));

    const onProgress = ({ fraction, label: text, state }) => {
        if (fetching !== run) return;
        label.textContent = text || (state === 'pending' ? 'Waiting in the queue' : 'Working');
        const known = typeof fraction === 'number';
        percent.textContent = known ? `${Math.round(fraction * 100)}%` : '';
        if (known) delete bar.dataset.indeterminate;
        else bar.dataset.indeterminate = 'true';
        fill.style.transform = known ? `scaleX(${fraction})` : '';
    };
    const settle = (change) => {
        Object.assign(params, { run: null }, change);
        if (isOpen() && current === params) show(params, 'none');
    };
    requestAudio(address, { source: service, signal: run.controller.signal, onProgress }).then(async (out) => {
        if (fetching !== run) return;
        fetching = null;
        // Never to a song other than the one it was asked for
        if (getSongKey() !== songAtOpen) return;
        if (out.matches) { settle({ matches: out.matches }); return; }
        stop.remove();
        out.file.provenance = makeProvenance({ method: 'service', service: service?.name });   // the search provider that gave it (provenance.js)
        const say = (text) => { label.textContent = text; };
        const failed = () => settle({ error: label.textContent });
        if (part === 'original') await addAndPrepare(out.file, say, failed, videoId);
        else await addFetched(out.file, part, say, failed, videoId);
    }).catch((e) => {
        if (fetching !== run) return;
        fetching = null;
        settle({ error: e?.message || 'Could not get the audio.' });
    }).finally(chrome);
}

function cancelFetch() {
    fetching?.controller.abort();
    fetching = null;
}

function addingView(wrap, { file }) {
    const status = note(`Adding ${file.name}…`);
    status.setAttribute('role', 'status');
    wrap.append(fact(file.name, 'Full band'), status);
    addAndPrepare(file, (text) => { status.textContent = text; }, () => {
        if (current?.view === 'adding') {
            wrap.append(actions(primary('Choose another file', () => chooseSong(status))));
        }
    });
    return 'Adding audio';
}

const VIEWS = { home: homeView, adding: addingView, part: partView, type: typeView, video: videoView, file: fileView, get: getView, stems: stemsView, stemFiles: stemFilesView, split: splitView, map: mapView, mapped: mappedView, midi: midiView, detail: detailView };

// --- Wiring ------------------------------------------------------------------------------------------------------------

export function initSoundEdit() {
    const modal = $(MODAL);
    if (!modal) return;
    askSplit();
    $('songAudioBtn')?.addEventListener('click', () => panelStep()?.run());
    $('soundToggleBtn')?.addEventListener('click', () => askService());
    // The panel's lists are redrawn whenever what the song has changes
    const lists = $('recBySlot');
    if (lists) new MutationObserver(showSongAudioOffer).observe(lists, { childList: true, subtree: true });
    [AUDIO_FILES_CHANGED_EVENT, SYNC_CHANGED_EVENT, 'majestictab:file-loaded'].forEach((evt) => window.addEventListener(evt, showSongAudioOffer));

    // A file downloaded in the browser can be dropped on the dialog while the song has no audio
    const takesDrop = () => isOpen() && !locked() && (current?.view === 'get' || current?.view === 'home') && (current.part || 'original') === 'original' && hasNoAudio();
    const dropMark = (on) => $('soundEditBody').firstElementChild?.classList.toggle('is-drop', on);
    modal.addEventListener('dragover', (e) => {
        if (!takesDrop()) return;
        e.preventDefault();
        e.stopPropagation();
        dropMark(true);
    });
    modal.addEventListener('dragleave', (e) => { if (!modal.contains(e.relatedTarget)) dropMark(false); });
    modal.addEventListener('drop', (e) => {
        if (!takesDrop()) return;
        e.preventDefault();
        e.stopPropagation();
        dropMark(false);
        const file = e.dataTransfer?.files?.[0];
        if (file) go({ view: 'adding', file });
    });
    $('editSoundsBtn')?.addEventListener('click', () => openSoundEdit());
    window.addEventListener(EDIT_SOUNDS_EVENT, (e) => {
        // `step`: the dock's part buttons and vocals toggle with nothing to play. The next step of the Sound panel's way in
        // (add or get the audio, map it, split it), or the part's own add view when that has nothing left to offer.
        if (e.detail?.view === 'step') {
            const step = panelStep();
            if (step) step.run(); else openSoundEdit(e.detail.part ? { view: 'type', part: e.detail.part } : undefined);
            return;
        }
        openSoundEdit(e.detail);
    });

    const dismiss = () => {
        if (adding || stemsBusy()) return;
        cancelSplit();
        cancelMapping();
        cancelFetch();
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
            if (current.view === 'home' || current.view === 'part' || (current.view === 'detail' && current.kind === 'missing')) {
                const top = $('soundEditBody').scrollTop;
                show(current, 'none');
                $('soundEditBody').scrollTop = top;
            }
        });
    };
    [SYNC_CHANGED_EVENT, AUDIO_FILES_CHANGED_EVENT, VIDEO_LIST_CHANGED_EVENT].forEach((evt) => window.addEventListener(evt, refresh));
    // Another song is another set of sounds
    window.addEventListener('majestictab:file-loaded', () => { if (isOpen() && getSongKey() !== songAtOpen) { cancelSplit(); cancelMapping(); cancelFetch(); close(); } });

    // Phones: the dialog rises from the bottom, and stays above the keyboard
    const viewport = window.visualViewport;
    const lift = () => {
        const covered = isOpen() ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
        modal.style.setProperty('--se-keyboard', `${Math.round(covered)}px`);
    };
    viewport?.addEventListener('resize', lift);
    viewport?.addEventListener('scroll', lift);
}
