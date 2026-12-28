// wrongSongCheck.js
// Before a tab file goes into a song's folder: when the file names a title of its own (a song pack's song facts, a Guitar Pro file's
// score title) and it is not the song's, the person is asked. A file with no title, as most PDF and text tabs, is added as it is, and
// an artist alone never counts (covers). File names are not read: they say too little.
import { closeTitle, titleSimilarity } from './bulkImport/pairing.js';

const PLACEHOLDER = /^(untitled|unknown|title|new song)$/i;

/** Does `fileTitle` read as another song than `songTitle`? False when either is missing. */
export function isOtherSong(fileTitle, songTitle) {
    // Apostrophes go first: the matchers would read "Dyer's" as two words
    const bare = (s) => String(s || '').replace(/['\u2019]/g, '').trim();
    const a = bare(fileTitle);
    const b = bare(songTitle);
    if (!a || !b || PLACEHOLDER.test(a)) return false;
    return !closeTitle(a, b) && titleSimilarity(a, b) < 0.5;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const named = (title, artist) => `“${title}”${artist ? ` by ${artist}` : ''}`;

/** Asks whether a file that names another song is added all the same. `file` and `song` are { title, artist }. Resolves true to add it. */
export function confirmOtherSong({ file, song }) {
    const modal = document.createElement('div');
    modal.className = 'theme-modal-backdrop';
    modal.innerHTML = `
    <div class="theme-modal-card" role="alertdialog" aria-modal="true" aria-labelledby="otherSongTitle" aria-describedby="otherSongText" style="max-width: 440px; width: 90%;">
      <div class="theme-modal-header">
        <div class="theme-modal-titles">
          <h5 class="modal-title mb-0 fs-6 fw-bold text-white" id="otherSongTitle">This file looks like a different song</h5>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" data-cancel aria-label="Close"><i class="bi-x-lg" aria-hidden="true"></i></button>
        </div>
      </div>
      <div class="theme-modal-body p-3">
        <p class="mb-0" id="otherSongText">It’s ${esc(named(file.title, file.artist))}. Add it to ${esc(named(song.title, song.artist))} anyway?</p>
      </div>
      <div class="d-flex justify-content-end gap-2 p-3 pt-0 border-0">
        <button type="button" class="btn btn-sm btn-theme-outline px-3" data-cancel>Cancel</button>
        <button type="button" class="btn btn-sm btn-theme-primary px-4" data-add>Add anyway</button>
      </div>
    </div>`;
    const opener = document.activeElement;
    return new Promise((resolve) => {
        let done = false;
        const close = (add) => {
            if (done) return;
            done = true;
            document.removeEventListener('keydown', onKey, true);
            modal.classList.add('is-closing');
            setTimeout(() => modal.remove(), 160);
            if (opener?.isConnected) opener.focus?.({ preventScroll: true });
            resolve(add);
        };
        function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); } }
        document.addEventListener('keydown', onKey, true);
        modal.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => close(false)));
        modal.querySelector('[data-add]').addEventListener('click', () => close(true));
        modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(false); });
        document.body.appendChild(modal);
        modal.style.display = 'flex';
        modal.querySelector('.btn[data-cancel]').focus({ preventScroll: true });
    });
}
