// soundSwitch.js
// The two axes of sound in the reader, kept apart:
//   - What you play, in the dock: Full band | Backing | Solo. The same words for the Synth and for the Original recording.
//     Synth: Backing is the mix without the guitars, Solo the guitars alone (the bass in bass mode). Original: each is its
//     slot; for a set of stems Backing is the set with the guitars muted and Solo the set with everything else muted.
//     Solo is shown only when there is something for it.
//   - Where it comes from, in the Sound panel: Synth | Original, a segmented control at the top of both panels.
// Both only press the controls that already hold the state (the track-mode radios, the slot rows and the hidden Synth and
// Original buttons that carry `active-audio-mode`), so the code that reads those keeps working.

import { onMixerChange, setSoundOff, isSoundOff, isSynthAvailable, canSoloTracks } from '../gpProcessor/gpPlayer.js';
import { switchRealAudioSlot, getActiveRecording, getActiveSlot, hasSolo } from '../audioSync/realAudioController.js';
import { SYNC_CHANGED_EVENT } from '../audioSync/syncStore.js';
import { AUDIO_FILES_CHANGED_EVENT } from '../audioSync/audioBackup.js';
import { VIDEO_LIST_CHANGED_EVENT } from '../soundPlayer.js';
import { isShown } from './readerPanels.js';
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
    initSourceSwitch();
    initPartToggle();
    initSlotRecordings();
}

// ---- Synth | Original, at the top of each Sound panel ----
function initSourceSwitch() {
    const synthBtn = $('mobileSynthToggleBtn');
    const originalBtn = $('mobileYtToggleBtn');
    if (!synthBtn || !originalBtn) return;

    const groups = [];
    [['synthDropdownPanel', '.synth-panel-header'], ['ytDropdownPanel', '.yt-panel-header']].forEach(([panelId, headerSel]) => {
        const panel = $(panelId);
        const header = panel?.querySelector(headerSel);
        if (!header) return;
        const group = document.createElement('div');
        group.className = 'hud-pill-group sound-source';
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', 'Sound');
        [['synth', 'Synth', synthBtn], ['original', 'Original', originalBtn], ['off', 'Off', null]].forEach(([kind, label, legacy]) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn btn-sm';
            btn.dataset.source = kind;
            btn.textContent = label;
            // The hidden dock button owns the switch (selectSound): the open panel follows the selection
            btn.addEventListener('click', () => {
                if (btn.getAttribute('aria-pressed') === 'true') return;
                if (kind === 'off') {
                    // Off is the Synth made silent: Original stops (its video sheet closes) and the Synth takes the transport
                    if (!synthBtn.classList.contains('active-audio-mode')) synthBtn.click();
                    applySoundOff(true);
                    sync();
                    return;
                }
                applySoundOff(false);
                // The two panels hang from the same bottom edge but differ in height, so the sheet's top edge (and the score
                // behind it) jumped on every switch. The panel that takes over keeps the height of the one it replaces.
                const open = groups.find(({ panel }) => panel.offsetHeight > 0 && getComputedStyle(panel).display !== 'none');
                if (open) groups.forEach(({ panel }) => { panel.style.minHeight = `${open.panel.offsetHeight}px`; });
                legacy.click();
            });
            group.append(btn);
        });
        header.insertBefore(group, header.firstElementChild);
        if (panelId === 'synthDropdownPanel') {
            const note = document.createElement('p');
            note.id = 'soundOffNote';
            note.className = 'small text-muted mb-0';
            note.textContent = 'No sound. Play scrolls the tab and moves the cursor. The click still sounds.';
            panel.querySelector('.synth-panel-body')?.prepend(note);
        }
        groups.push({ group, panel });
    });

    const sync = () => {
        const synthOn = synthBtn.classList.contains('active-audio-mode');
        const originalOn = originalBtn.classList.contains('active-audio-mode');
        if (originalOn && isSoundOff()) applySoundOff(false);
        const selected = isSoundOff() ? 'off' : originalOn ? 'original' : synthOn ? 'synth' : (shown(synthBtn) ? 'synth' : 'original');
        groups.forEach(({ group, panel }) => {
            group.querySelectorAll('button').forEach((btn) => {
                const kind = btn.dataset.source;
                btn.setAttribute('aria-pressed', String(kind === selected));
                btn.disabled = kind === 'off' ? !(shown(synthBtn) && isSynthAvailable()) : !shown(kind === 'synth' ? synthBtn : originalBtn);
            });
            window.refreshSlidingPills?.(panel, true);
        });
    };
    [synthBtn, originalBtn].forEach((el) => watch(el, ['style', 'class'], sync));
    onMixerChange(sync);
    // The held height only lasts while the panel stays open
    groups.forEach(({ panel }) => watch(panel, ['style', 'class'], () => {
        if (panel.style.minHeight && getComputedStyle(panel).display === 'none') panel.style.minHeight = '';
    }));
    // A panel that opens measures its pill then
    groups.forEach(({ panel }) => watch(panel, ['style', 'class'], () => window.refreshSlidingPills?.(panel, true)));
    sync();
}

// ---- Full band | Backing | Solo, in the dock ----
const PARTS = { full: ['original', 'synthTrackFullBand'], backing: ['backing', 'synthTrackNoGuitars'], solo: ['solo', 'synthTrackGuitarsOnly'] };

function initPartToggle() {
    const buttons = { full: $('dockFullBandBtn'), backing: $('dockBackingBtn'), solo: $('dockSoloBtn') };
    const synthBtn = $('mobileSynthToggleBtn');
    const originalBtn = $('mobileYtToggleBtn');
    if (Object.values(buttons).some((b) => !b) || !synthBtn || !originalBtn) return;

    const originalOn = () => originalBtn.classList.contains('active-audio-mode');

    const sync = () => {
        const any = shown(synthBtn) || shown(originalBtn);
        let part = 'full';
        let enabled = true;
        let solo = false;
        let target = 'guitars';
        if (originalOn()) {
            const slot = getActiveSlot();
            part = slot === 'original' ? 'full' : slot;
            solo = hasSolo();
        } else {
            const radio = (p) => $(PARTS[p][1]);
            const noGuitars = radio('backing');
            // Backing and Solo are the synth without, or with only, its guitar tracks: only a Guitar Pro file has them
            enabled = document.body.classList.contains('gp-file-active') && Boolean(noGuitars) && !noGuitars.disabled;
            part = Object.keys(PARTS).find((p) => radio(p)?.checked) || null;
            solo = enabled && (part === 'solo' || canSoloTracks());
            if (/bass/i.test($('synthTrackNoGuitarsLabel')?.textContent || '')) target = 'bass';
        }
        for (const [name, button] of Object.entries(buttons)) {
            button.hidden = !any || (name === 'solo' && !solo);
            button.setAttribute('aria-pressed', String(part === name));
            button.disabled = isSoundOff() || (!enabled && !originalOn());
        }
        buttons.full.title = 'Play the full band';
        buttons.backing.title = originalOn() ? 'Play the backing' : `Play the backing, without the ${target}`;
        buttons.solo.title = `Play the ${target === 'bass' ? 'bass' : 'guitar'} alone`;
    };

    const press = (part) => {
        if (originalOn()) {
            switchRealAudioSlot(PARTS[part][0]);
            // A part nothing is attached to: open the Sound panel, where one is added
            if (part !== 'full' && !getActiveRecording() && !isShown($('ytDropdownPanel'))) $('soundToggleBtn')?.click();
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
