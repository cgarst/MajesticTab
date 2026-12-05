// slotRecordings.js
// What the Sound panel can play, as three expandable sections, Full band, Backing and Guitars (Bass in bass mode), in the style of the rows the panel
// folds other things under. Each lists the Synth, where it can play that part, and the part's recordings; each row names what
// that part plays now, so all three can be read without opening anything. Pressing a source makes it the sound, and that part
// the active one (the dock follows). The lists the panel always had (#recEmbeddedList, #afFileList, #ytVideoList) keep
// rendering for the active slot as hidden state; this reads the same data for every slot.
// Which section is open: the active part's, and the dock changing part opens that part's. The person's own opening and
// closing stands until that happens.
// Recordings are added, moved and removed in Edit sounds (soundEdit.js); here a press only chooses. A part with nothing
// to play is a button that opens Edit sounds on adding to it.
//
// Which recordings a part lists: see filesForPart (audioFilePlayer.js) and partVideos (soundPlayer.js); the audio in the
// Guitar Pro file is under Full band.

import { switchRealAudioSlot, switchRealAudioSource, getActiveSlot, slotSelection, hasEmbeddedAudio } from './realAudioController.js';
import { buildFileRows, buildMissingFileRows, filesForPart } from './audioFilePlayer.js';
import { buildVideoRows, handleVideoListClick, VIDEO_LIST_CHANGED_EVENT } from '../soundPlayer.js';
import { SYNC_CHANGED_EVENT } from './syncStore.js';
import { STEM_MUTES_EVENT } from './stemSet.js';
import { SLOTS, slotName } from './slots.js';
import { getInstrumentMode } from '../utils/tuningUtils.js';
import { AUDIO_FILES_CHANGED_EVENT } from './audioBackup.js';

const $ = (id) => document.getElementById(id);

function sourceRow(title, detail, selected, onPress) {
    const row = document.createElement('div');
    row.className = 'vrow';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', selected ? 'true' : 'false');
    const rd = document.createElement('span'); rd.className = 'rd'; rd.setAttribute('aria-hidden', 'true');
    const t = document.createElement('span'); t.className = 't';
    const b = document.createElement('b'); b.textContent = title;
    const sub = document.createElement('span'); sub.textContent = detail;
    t.append(b, sub);
    btn.append(rd, t);
    btn.addEventListener('click', onPress);
    row.append(btn);
    return row;
}

/** `synth` is what the sections need to know about the Synth (synthSource in utils/soundSwitch.js) */
export function initSlotRecordings({ synth }) {
    const host = $('recBySlot');
    if (!host) return;

    // A recording is the Original: that becomes the sound, then its part the active one
    const goOriginal = (slot) => { synth.useOriginal(); if (getActiveSlot() !== slot) switchRealAudioSlot(slot); };

    const groups = SLOTS.map((slot) => {
        const group = document.createElement('details');
        group.className = 'rec-part';
        group.dataset.slot = slot;
        const summary = document.createElement('summary');
        const title = document.createElement('span');
        const now = document.createElement('span');
        now.className = 'rec-part-now';
        summary.append(title, now);
        const list = document.createElement('div');
        list.className = 'rec-slots';
        list.setAttribute('role', 'radiogroup');
        const empty = document.createElement('button');
        empty.type = 'button';
        empty.className = 'rec-part-empty';
        empty.textContent = 'No recording';
        empty.addEventListener('click', () => window.dispatchEvent(new CustomEvent('majestictab:edit-sounds', { detail: { view: 'type', part: slot } })));
        group.append(summary, list, empty);
        host.append(group);
        list.addEventListener('click', (e) => handleVideoListClick(e, () => goOriginal(slot)));
        return { slot, group, title, list, empty, now };
    });
    const sectionOf = (slot) => groups.find((g) => g.slot === slot)?.group;

    const render = () => {
        const synthOn = synth.selected();
        const silent = synth.silent();
        groups.forEach(({ slot, title, list, empty, now }) => {
            // The third part is named for the instrument, which can differ from song to song
            const name = slotName(slot, getInstrumentMode());
            title.textContent = name;
            list.setAttribute('aria-label', `Recordings for ${name}`);
            empty.setAttribute('aria-label', `No recording. Add to ${name}`);
            const goHere = () => goOriginal(slot);
            const sel = slotSelection(slot);
            const rows = [];
            if (slot === 'original' && hasEmbeddedAudio()) {
                rows.push(sourceRow('Audio in the Guitar Pro file', 'Stored in the song file · Mapped', sel?.kind === 'embedded', () => { goHere(); switchRealAudioSource('embedded'); }));
            }
            rows.push(...buildFileRows({
                slot,
                include: filesForPart(slot, sel),
                selected: (id) => sel?.kind === 'local' && sel.audioId === id,
                beforeSelect: goHere
            }));
            if (slot === 'original') rows.push(...buildMissingFileRows());
            rows.push(...buildVideoRows(slot));
            const recording = rows.map((r) => r.querySelector('[aria-checked="true"] .t b')).find(Boolean)?.textContent;
            // The dot marks only what is playing: nothing in the other parts, no recording while the Synth is the sound
            const playing = !silent && synth.activePart() === slot;
            if (synthOn || !playing) rows.forEach((r) => r.querySelector('[role="radio"]')?.setAttribute('aria-checked', 'false'));
            const offered = synth.offers(slot);
            if (offered) rows.unshift(sourceRow('Synth', synth.detail(slot), synthOn && playing, () => synth.play(slot)));

            const focused = [...list.querySelectorAll('button')].indexOf(document.activeElement);
            list.replaceChildren(...rows);
            if (focused >= 0) list.querySelectorAll('button')[focused]?.focus({ preventScroll: true });
            empty.hidden = rows.length > 0;
            // The row says what the part plays
            now.textContent = silent ? 'Sound off' : (synthOn && offered ? 'Synth' : recording) || 'No recording';
        });
    };

    // Which sections start open: see the header
    let lastActive = null;
    let noneWas = false;
    const arrange = () => {
        const active = synth.activePart();
        const none = groups.every((g) => !g.empty.hidden);
        if (none && !noneWas) {
            // With nothing to play the sections are the whole panel
            groups.forEach(({ group }) => { group.open = true; });
        } else if (active !== lastActive) {
            groups.forEach(({ slot, group }) => { if (slot === active) group.open = true; else if (lastActive === null) group.open = false; });
        }
        lastActive = active;
        noneWas = none;
    };

    let queued = false;
    const queue = () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; render(); arrange(); });
    };

    // Anything that changes a recording, a slot or the source re-renders the sections
    ['recEmbeddedList', 'afFileList', 'ytVideoList'].forEach((id) => {
        if ($(id)) new MutationObserver(queue).observe($(id), { childList: true });
    });
    window.addEventListener(VIDEO_LIST_CHANGED_EVENT, queue);
    ['slotRowOriginal', 'slotRowBacking', 'slotRowSolo'].forEach((id) => {
        if ($(id)) new MutationObserver(queue).observe($(id), { attributes: true, attributeFilter: ['aria-checked'] });
    });
    [SYNC_CHANGED_EVENT, AUDIO_FILES_CHANGED_EVENT, STEM_MUTES_EVENT].forEach((evt) => window.addEventListener(evt, queue));
    synth.watch(queue);
    render();
    arrange();
}
