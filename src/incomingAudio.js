// incomingAudio.js
// A recording that comes into the app from outside: shared to it, opened with it, or dropped on it. It goes to the song a
// browser search is waiting for (searchHandback.js) or, without one, to a song the person picks here.
// Styles: the match dialog's and .song-pick, in design.css.

import { claimForPendingSearch, readPendingSearch } from './searchHandback.js';
import { showToast } from './utils/toast.js';

const ID = 'songPickModal';
const CLOSE_MS = 150;
const SHOWN = 100;

/**
 * Adds a recording to a song. The open song goes through Edit sounds, which maps and splits it; another song is added to
 * where it is.
 * @param {File} file
 * @param {{id?: string|null, playerKey?: string|null}} song
 * @param {string} part a slot: 'original' (Full band), 'backing' or 'solo'
 * @returns {Promise<boolean>} true when the file was taken
 */
export async function addAudioForSong(file, song, part = 'original') {
    const { getSongKey, playerState } = await import('./songState.js');
    const open = (song.playerKey && getSongKey() === song.playerKey) || (song.id && playerState.librarySongId === song.id);
    if (open) {
        const { EDIT_SOUNDS_EVENT } = await import('./audioSync/soundEdit.js');
        const detail = part === 'original' ? { view: 'adding', file } : { view: 'file', part, file };
        window.dispatchEvent(new CustomEvent(EDIT_SOUNDS_EVENT, { detail }));
        return true;
    }
    if (!song.id) { showToast('Open the song again to add this audio', 'warning', 4000); return false; }
    const { attachAudioToSong } = await import('./fileProviders.js');
    return attachAudioToSong(file, { id: song.id }, { role: part });
}

/** A recording from outside. Nothing is opened for it: it is added to a song or left alone. */
export async function receiveAudio(file) {
    const pending = readPendingSearch();
    if (pending?.kind === 'audio' && await claimForPendingSearch(file)) return;
    await pickSongFor(file);
}

/** "Add to which song?": the library's songs, the open one first, with a search box and the part the file is. */
export async function pickSongFor(file) {
    const [{ folderLibrarySongs }, { playerState }, { SLOTS, slotName }, { getInstrumentMode }] = await Promise.all([
        import('./folderLibrarySongs.js'), import('./songState.js'), import('./audioSync/slots.js'), import('./utils/tuningUtils.js'),
    ]);
    const songs = await folderLibrarySongs().catch(() => null);
    if (!songs?.length) { showToast('Add a song to your library first, then add its audio', 'info', 4000); return; }
    const openId = playerState.librarySongId;
    const sorted = [...songs].sort((a, b) => (b.id === openId) - (a.id === openId) || a.title.localeCompare(b.title));

    document.getElementById(ID)?.remove();
    const modal = document.createElement('div');
    modal.id = ID;
    modal.className = 'theme-modal-backdrop';
    modal.innerHTML = `
    <div class="theme-modal-card match-card" role="dialog" aria-modal="true" aria-labelledby="songPickTitle">
      <div class="p-3 pb-2">
        <h5 class="modal-title fs-6 fw-bold mb-1" id="songPickTitle">Add audio to a song</h5>
        <div class="small match-sub" id="songPickFile"></div>
      </div>
      <div class="match-search">
        <input type="text" class="form-control" id="songPickSearch" placeholder="Search your songs" aria-label="Search your songs" autocomplete="off" spellcheck="false">
        <select class="form-select song-pick-part" id="songPickPart" aria-label="Use as"></select>
      </div>
      <div class="match-list" id="songPickList"></div>
      <div class="d-flex justify-content-end p-3">
        <button type="button" class="btn btn-sm btn-theme-outline px-3" id="songPickCancel">Cancel</button>
      </div>
    </div>`;
    const $ = (id) => modal.querySelector(`#${id}`);
    $('songPickFile').textContent = file.name;
    for (const part of SLOTS) $('songPickPart').append(new Option(slotName(part, getInstrumentMode()), part));

    const close = () => {
        document.removeEventListener('keydown', onKey, true);
        modal.classList.add('is-closing');
        setTimeout(() => modal.remove(), CLOSE_MS);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    const list = () => {
        const words = $('songPickSearch').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const found = sorted.filter((s) => words.every((w) => `${s.title} ${s.artist} ${s.album}`.toLowerCase().includes(w)));
        const rows = found.slice(0, SHOWN).map((song) => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'song-pick-row';
            const title = document.createElement('span');
            title.textContent = song.title;
            const sub = document.createElement('span');
            sub.className = 'match-sub small';
            sub.textContent = [song.artist, song.id === openId ? 'Open now' : ''].filter(Boolean).join(' · ');
            row.append(title, sub);
            row.addEventListener('click', async () => {
                const part = $('songPickPart').value;
                close();
                await addAudioForSong(file, { id: song.id }, part);
            });
            return row;
        });
        if (!rows.length || found.length > SHOWN) {
            const note = document.createElement('div');
            note.className = 'match-sub small p-2';
            note.textContent = rows.length ? 'Search to find more songs.' : 'No songs found.';
            rows.push(note);
        }
        $('songPickList').replaceChildren(...rows);
    };
    $('songPickSearch').addEventListener('input', list);
    $('songPickCancel').addEventListener('click', close);
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(modal);
    modal.style.display = 'flex';
    modal.classList.add('show');
    list();
    if (!window.matchMedia('(pointer: coarse)').matches) $('songPickSearch').focus({ preventScroll: true });
}
