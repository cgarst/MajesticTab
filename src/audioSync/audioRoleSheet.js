// audioSync/audioRoleSheet.js
// Asks what an audio file added to a song in the folder library is: Original, Backing, Solo or Alternate (decided 2026-11-24: no role is picked for the person).
// Used only for a path song; the old add flow never calls it. Resolves the role, or null when the person cancels or closes the sheet.
import { openModal, closeModal, wireModal } from '../gpProcessor/mixerPanel.js';

const MODAL = 'addAudioRoleModal';
export const AUDIO_ROLES = Object.freeze([['original', 'Original', 'The recording the song is played from.'], ['backing', 'Backing', 'A track to play along with.'], ['solo', 'Solo', 'The guitar part on its own.'], ['alternate', 'Alternate', 'Another version, such as a live take.']]);

let wired = false;

export function askAudioRole(fileName = '') {
    const modal = document.getElementById(MODAL);
    const body = document.getElementById('addAudioRoleBody');
    if (!modal || !body) return Promise.resolve(null);
    if (!wired) { wireModal(MODAL, null); wired = true; }
    return new Promise((resolve) => {
        let done = false;
        let chosen = null;
        const finish = (role) => { if (done) return; done = true; watch.disconnect(); resolve(role); };
        body.replaceChildren();
        const intro = document.createElement('p');
        intro.className = 'add-stems-intro';
        intro.textContent = fileName ? `What is ${fileName}?` : 'What is this recording?';
        const list = document.createElement('div');
        list.className = 'add-stems-list';
        list.setAttribute('role', 'radiogroup');
        list.setAttribute('aria-label', 'Kind of recording');
        const add = document.createElement('button');
        add.type = 'button'; add.className = 'btn btn-sm btn-theme-primary'; add.textContent = 'Add audio file'; add.disabled = true;
        const cancel = document.createElement('button');
        cancel.type = 'button'; cancel.className = 'btn btn-sm btn-theme-outline'; cancel.textContent = 'Cancel';
        for (const [role, label, hint] of AUDIO_ROLES) {
            const row = document.createElement('label');
            row.className = 'add-audio-role-row';
            const radio = document.createElement('input');
            radio.type = 'radio'; radio.name = 'addAudioRole'; radio.value = role;
            radio.addEventListener('change', () => { chosen = role; add.disabled = false; });
            const text = document.createElement('span');
            text.className = 'add-audio-role-text';
            const name = document.createElement('span'); name.textContent = label;
            const note = document.createElement('span'); note.className = 'add-stems-meta'; note.textContent = hint;
            text.append(name, note);
            row.append(radio, text);
            list.append(row);
        }
        const actions = document.createElement('div');
        actions.className = 'add-stems-actions';
        actions.append(cancel, add);
        body.append(intro, list, actions);
        // closing by the backdrop, the close button or Escape ends the question with no role
        const watch = new MutationObserver(() => { if (!modal.classList.contains('show')) finish(null); });
        watch.observe(modal, { attributes: true, attributeFilter: ['class'] });
        cancel.addEventListener('click', () => closeModal(MODAL));
        add.addEventListener('click', () => { if (!chosen) return; finish(chosen); closeModal(MODAL); });
        openModal(MODAL);
    });
}
