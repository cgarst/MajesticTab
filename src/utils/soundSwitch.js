// soundSwitch.js
// What plays, in the reader:
//   - Which part, in the dock: Full band | Backing | Guitars (Bass in bass mode; the slot is 'solo'). The same words for
//     the Synth and for the Original recording. Synth: Backing is the mix without the guitars, Guitars the guitars alone,
//     both only when the file has guitars and something else. Original: each is its slot; for a set of stems Backing is
//     the set with the guitars muted and Guitars the set with everything else muted. All three are always shown: a part
//     nothing can play yet is marked (`is-offer`), and pressing it opens the Sound panel's next step towards one.
//   - Where it comes from, in the Sound panel: under Full band, Backing and Guitars the Synth is listed beside the recordings
//     (slotRecordings.js), and pressing one makes it the sound. The switch beside the Sound title turns sound off.
// There are two Sound panels, one for the Synth's settings and one for the Original's; the sections and the switch are one
// block that moves into whichever is open. All of it only presses the controls that already hold the state (the track-mode
// radios, the slot rows and the hidden Synth and Original buttons that carry `active-audio-mode`).

import { onMixerChange, setSoundOff, isSoundOff, isSynthAvailable, canSoloTracks, playPauseSynth, isSynthPlaying, followSeekToBar } from '../gpProcessor/gpPlayer.js';
import { switchRealAudioSlot, slotSelection, getActiveSlot, hasSolo, hasBacking, isRealAudioPlaying, playPauseRealAudio } from '../audioSync/realAudioController.js';
import { SYNC_CHANGED_EVENT, loadRecord } from '../audioSync/syncStore.js';
import { AUDIO_FILES_CHANGED_EVENT } from '../audioSync/audioBackup.js';
import { VIDEO_LIST_CHANGED_EVENT } from '../soundPlayer.js';
import { getSongKey } from '../songState.js';
import { isShown } from './readerPanels.js';
import { getInstrumentMode } from './tuningUtils.js';
import { slotName } from '../audioSync/slots.js';
import { midiLinkState } from '../classtab/midiSynth.js';
import { initSlotRecordings } from '../audioSync/slotRecordings.js';

const $ = (id) => document.getElementById(id);
const shown = (el) => Boolean(el) && el.style.display !== 'none';
const watch = (el, filter, cb) => { if (el) new MutationObserver(cb).observe(el, { attributes: true, attributeFilter: filter }); };

// Sound Off: the Synth keeps driving the cursor and the page, silently. Temporary: it ends when another file opens.
export const SOUND_OFF_EVENT = 'majestictab:sound-off';
function applySoundOff(on) {
    if (isSoundOff() === on) return;
    setSoundOff(on);
    document.body.classList.toggle('sound-off', on);
    const label = $('soundToggleBtn')?.querySelector('.bar-btn-label');
    if (label) label.textContent = on ? 'Sound off' : 'Sound';
    window.dispatchEvent(new CustomEvent(SOUND_OFF_EVENT, { detail: { off: on } }));
}

export function initSoundSwitch() {
    window.addEventListener('majestictab:file-loaded', () => applySoundOff(false));
    initSoundPanel();
    initPartToggle();
    initSlotRecordings({ synth: synthSource });
}

// ---- The two Sound panels as one ----

const PANEL_IDS = ['synthDropdownPanel', 'ytDropdownPanel'];

/** The two panels hang from the same bottom edge but differ in height: the one that takes over keeps the height of the one it replaces */
function holdHeight() {
    const panels = PANEL_IDS.map($).filter(Boolean);
    const open = panels.find((panel) => isShown(panel) && panel.offsetHeight > 0);
    if (open) panels.forEach((panel) => { panel.style.minHeight = `${open.offsetHeight}px`; });
}

/** Makes the Synth or the Original the sound, through the hidden button that owns the switch (selectSound): the open panel follows */
function useSource(kind) {
    applySoundOff(false);
    const legacy = $(kind === 'synth' ? 'mobileSynthToggleBtn' : 'mobileYtToggleBtn');
    if (!legacy || legacy.classList.contains('active-audio-mode')) return;
    holdHeight();
    legacy.click();
}

const originalSelected = () => Boolean($('mobileYtToggleBtn')?.classList.contains('active-audio-mode'));
const synthThere = () => shown($('mobileSynthToggleBtn')) && isSynthAvailable();
const gpTracks = () => document.body.classList.contains('gp-file-active');
const checkedTrackPart = () => Object.keys(PARTS).find((p) => $(PARTS[p][1])?.checked) || null;

/** What the sections (slotRecordings.js) need to know about the Synth. Parts are named as the slots are. */
const synthSource = {
    selected: () => !originalSelected() && synthThere(),
    silent: () => isSoundOff(),
    /** A Guitar Pro file with other instruments can leave the guitars out or play them alone; else the synth is only the full band */
    offers(slot) {
        if (!synthThere()) return false;
        if (slot === 'original') return true;
        if (!gpTracks()) return false;
        return canSoloTracks();
    },
    detail(slot) {
        if (!gpTracks()) {
            if (midiLinkState()?.linked === false) return 'No MIDI file, so no sound';
            return $('synthHearSilentScroll')?.checked ? 'Silent: Play only moves the page' : 'Plays the MIDI file';
        }
        const target = getInstrumentMode() === 'bass' ? 'bass' : 'guitar';
        if (slot === 'backing') return `Without the ${target} tracks`;
        if (slot === 'solo') return `The ${target} tracks alone`;
        return checkedTrackPart() ? 'All tracks' : 'Your own mix of the tracks';
    },
    /** The part that is playing, whichever the source */
    activePart() {
        if (originalSelected() || !gpTracks()) return originalSelected() ? getActiveSlot() : 'original';
        const part = checkedTrackPart();
        return part ? PARTS[part][0] : 'original';
    },
    play(slot) {
        useSource('synth');
        if (gpTracks()) $(Object.values(PARTS).find(([s]) => s === slot)[1])?.click();
    },
    useOriginal: () => useSource('original'),
    watch(cb) {
        [$('mobileSynthToggleBtn'), $('mobileYtToggleBtn')].forEach((el) => watch(el, ['style', 'class'], cb));
        document.querySelectorAll('input[name="synthTrackMode"], input[name="synthHearMidiMode"]').forEach((radio) => radio.addEventListener('change', cb));
        watch(document.body, ['class'], cb);
        window.addEventListener(SOUND_OFF_EVENT, cb);
        onMixerChange(cb);
    }
};

/** Does the Synth make sound for a part of the open tab: what Edit sounds says covers a part with no recording. */
export function synthCovers(slot) {
    if (!synthSource.offers(slot)) return false;
    if (!gpTracks()) return midiLinkState()?.linked !== false;
    return slot !== 'backing' || !$(PARTS.backing[1])?.disabled;
}

function initSoundPanel() {
    const synthBtn = $('mobileSynthToggleBtn');
    const originalBtn = $('mobileYtToggleBtn');
    const parts = $('soundParts');
    const power = $('soundPower');
    const on = $('soundPowerSwitch');
    const panels = PANEL_IDS.map($);
    if (!synthBtn || !originalBtn || !parts || !power || !on || panels.some((p) => !p)) return;

    panels.forEach((panel) => {
        const header = panel.querySelector('.synth-panel-header, .sound-panel-header');
        const title = document.createElement('span');
        title.className = 'sound-source';
        title.textContent = 'Sound';
        header?.insertBefore(title, header.firstElementChild);
    });

    // The shared block sits first in the open panel, and the switch in its header, right of the title
    const place = () => {
        const panel = panels.find((p) => isShown(p));
        const body = panel?.querySelector('.synth-panel-body, .sound-panel-body');
        const title = panel?.querySelector('.sound-source');
        if (!body || !title) return;
        if (parts.parentNode === body && power.previousElementSibling === title) return;
        const focused = document.activeElement;
        const refocus = parts.contains(focused) || power.contains(focused);
        body.prepend(parts);
        title.after(power);
        if (refocus) focused.focus({ preventScroll: true });
        window.refreshSlidingPills?.(panel, true);
    };

    // Off is the Synth made silent: the Original stops (its video sheet closes) and the Synth takes the transport.
    // Switching sound back on returns to what was playing.
    let before = 'synth';
    on.addEventListener('change', () => {
        if (!on.checked) {
            before = originalSelected() ? 'original' : 'synth';
            useSource('synth');
            applySoundOff(true);
        } else {
            applySoundOff(false);
            if (before === 'original') useSource('original');
        }
        sync();
    });

    const sync = () => {
        if (originalSelected() && isSoundOff()) applySoundOff(false);
        on.checked = !isSoundOff();
        on.disabled = !isSoundOff() && !synthThere();
        power.title = isSoundOff() ? 'Turn sound on' : 'Turn sound off';
    };
    [synthBtn, originalBtn].forEach((el) => watch(el, ['style', 'class'], sync));
    window.addEventListener(SOUND_OFF_EVENT, sync);
    onMixerChange(sync);
    panels.forEach((panel) => watch(panel, ['style', 'class'], () => {
        // The held height only lasts while the panel stays open
        if (panel.style.minHeight && getComputedStyle(panel).display === 'none') panel.style.minHeight = '';
        place();
        sync();
        window.refreshSlidingPills?.(panel, true);
    }));
    sync();
}

// ---- Full band | Backing | Guitars (Bass), in the dock ----
const PARTS = { full: ['original', 'synthTrackFullBand'], backing: ['backing', 'synthTrackNoGuitars'], solo: ['solo', 'synthTrackGuitarsOnly'] };

function initPartToggle() {
    const buttons = { full: $('dockFullBandBtn'), backing: $('dockBackingBtn'), solo: $('dockSoloBtn') };
    const synthBtn = $('mobileSynthToggleBtn');
    const originalBtn = $('mobileYtToggleBtn');
    if (Object.values(buttons).some((b) => !b) || !synthBtn || !originalBtn) return;

    const originalOn = () => originalBtn.classList.contains('active-audio-mode');

    /** What can play each part now. A part with nothing to play still has its button: pressing it is the way to get one. */
    const reach = () => {
        const isGp = document.body.classList.contains('gp-file-active');
        const radio = (p) => $(PARTS[p][1]);
        // Backing and Guitars are the synth without, or with only, its guitar tracks: only a Guitar Pro file has them
        const tracks = isGp && Boolean(radio('backing')) && !radio('backing').disabled && canSoloTracks();
        return {
            full: synthThere() || Boolean(slotSelection('original')),
            backing: tracks || hasBacking(),
            solo: tracks || hasSolo()
        };
    };

    const sync = () => {
        const bass = getInstrumentMode() === 'bass';
        const target = bass ? 'bass' : 'guitar';
        const can = reach();
        let part;
        if (originalOn()) {
            const slot = getActiveSlot();
            part = slot === 'original' ? 'full' : slot;
        } else {
            const isGp = document.body.classList.contains('gp-file-active');
            const radio = (p) => $(PARTS[p][1]);
            part = isGp && !radio('backing')?.disabled ? (Object.keys(PARTS).find((p) => radio(p)?.checked) || null) : 'full';
        }
        // With nothing to play at all, no part is the one playing
        if (!can.full && !can.backing && !can.solo) part = null;
        for (const [name, button] of Object.entries(buttons)) {
            button.hidden = false;
            button.setAttribute('aria-pressed', String(part === name));
            button.classList.toggle('is-offer', !can[name]);
            button.disabled = isSoundOff();
        }
        const label = buttons.solo.querySelector('.audio-src-label');
        if (label) label.textContent = slotName('solo', target);
        buttons.full.title = can.full ? 'Play the full band' : 'Get the song’s audio for the full band';
        buttons.backing.title = !can.backing ? 'Get a backing track: the song without the guitars' : originalOn() ? 'Play the backing' : `Play the backing, without the ${target}`;
        buttons.solo.title = can.solo ? `Play the ${target} alone` : `Get the ${target} alone, split from the song’s audio`;
    };

    const press = (part) => {
        // Nothing plays this part yet: the Sound panel's way to get it (add or get the audio, map it, split it into stems)
        if (!reach()[part]) {
            window.dispatchEvent(new CustomEvent('majestictab:edit-sounds', { detail: { view: 'step', part: PARTS[part][0] } }));
            return;
        }
        const slot = PARTS[part][0];
        const playing = isRealAudioPlaying() || isSynthPlaying();
        // Each part plays what is chosen for it: its recording if it has one, else the Synth. Switching parts moves between them.
        if (originalOn()) {
            if (slot === 'original' && !slotSelection('original') && synthThere()) { synthSource.play('original'); return; }
            switchRealAudioSlot(slot);
            // Nothing is chosen for this part (and no stem set carried over): the Synth makes it
            if (!slotSelection(slot) && synthCovers(slot)) {
                synthSource.play(slot);
                if (playing && !isSynthPlaying()) playPauseSynth();
            }
            return;
        }
        if (slotSelection(slot) || (slot === 'original' ? !synthThere() : !(gpTracks() && canSoloTracks()))) {
            // The cursor is where the Synth was: a mapped recording starts there, paused or playing
            const tick = window.gpApi?.tickPosition;
            useSource('original');
            switchRealAudioSlot(slot);
            const media = slotSelection(slot);
            const mapped = Boolean(media && media.kind !== 'embedded' && loadRecord(getSongKey(), media)?.points?.length);
            Promise.resolve(playing && !isRealAudioPlaying() ? playPauseRealAudio() : null)
                .then(() => { if (mapped && Number.isFinite(tick)) followSeekToBar(tick, null); });
            return;
        }
        $(PARTS[part][1])?.click();
    };
    Object.entries(buttons).forEach(([name, button]) => button.addEventListener('click', () => press(name)));

    [synthBtn, originalBtn].forEach((el) => watch(el, ['style', 'class'], sync));
    ['slotRowOriginal', 'slotRowBacking', 'slotRowSolo'].forEach((id) => watch($(id), ['aria-checked'], sync));
    document.querySelectorAll('input[name="synthTrackMode"]').forEach((radio) => {
        radio.addEventListener('change', sync);
        watch(radio, ['disabled'], sync);
    });
    watch(document.body, ['class'], sync);
    [SOUND_OFF_EVENT, SYNC_CHANGED_EVENT, VIDEO_LIST_CHANGED_EVENT, AUDIO_FILES_CHANGED_EVENT].forEach((evt) => window.addEventListener(evt, sync));
    onMixerChange(sync);
    sync();
}
