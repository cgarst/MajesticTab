// audioSync/soundMixer.js
// The mixer dialog (#soundMixerModal), opened from the Sound panel. It mixes what is playing: the Synth's tracks, or the
// parts of a set of stems when that set is the Original's sound. With neither, the panel has no Mixer button. The strips
// themselves are built where they always were (gpProcessor/gpHandler.js and audioFilePlayer.js renderStems); this only
// decides which of the two is shown. Mute vocals stays in the panel, beside the button.

import { wireModal, closeModal } from '../gpProcessor/mixerPanel.js';
import { isSoundOff, onMixerChange } from '../gpProcessor/gpPlayer.js';
import { SOUND_OFF_EVENT } from '../utils/soundSwitch.js';

const MODAL = 'soundMixerModal';
const TITLES = { synth: 'Synth mixer', stems: 'Original mixer' };
const $ = (id) => document.getElementById(id);

/** 'synth', 'stems' or null: what there is to mix in the sound that is selected */
function mixerKind() {
    if (isSoundOff()) return null;
    if ($('mobileYtToggleBtn')?.classList.contains('active-audio-mode')) {
        return $('ytDropdownPanel')?.dataset.recSource === 'local' && $('afStemSection') && !$('afStemSection').hidden ? 'stems' : null;
    }
    const section = $('synthMixerSection');
    return $('mobileSynthToggleBtn')?.classList.contains('active-audio-mode') && section?.style.display !== 'none' && $('synthMixerList')?.childElementCount
        ? 'synth' : null;
}

export function initSoundMixer() {
    const modal = $(MODAL);
    if (!modal) return;
    const sync = () => {
        const kind = mixerKind();
        $('soundMixerBtn').hidden = !kind;
        $('stemVocalsRow').hidden = kind !== 'stems';
        if (kind) {
            modal.dataset.kind = kind;
            $('soundMixerTitle').textContent = TITLES[kind];
        } else if (modal.classList.contains('show')) closeModal(MODAL);
    };
    wireModal(MODAL, 'soundMixerBtn', sync);
    const watch = (id, options) => { if ($(id)) new MutationObserver(sync).observe($(id), options); };
    watch('mobileSynthToggleBtn', { attributes: true, attributeFilter: ['class'] });
    watch('mobileYtToggleBtn', { attributes: true, attributeFilter: ['class'] });
    watch('ytDropdownPanel', { attributes: true, attributeFilter: ['data-rec-source'] });
    watch('afStemSection', { attributes: true, attributeFilter: ['hidden'] });
    watch('synthMixerSection', { attributes: true, attributeFilter: ['style'] });
    watch('synthMixerList', { childList: true });
    window.addEventListener(SOUND_OFF_EVENT, sync);
    window.addEventListener('majestictab:file-loaded', () => { if (modal.classList.contains('show')) closeModal(MODAL); sync(); });
    onMixerChange(sync);
    sync();
}
