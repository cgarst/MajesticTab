// searchHandback.js
// The way back from a web search. Find tab opens the system browser and leaves a marker (the song, its artist and title,
// the time; see openWebSearch in webSearch.js). A tab file the operating system then hands to the app (Open with, or a
// share sheet on a phone) within PENDING_TTL_MS is offered to that song: the user confirms, or chooses to open it without
// adding, and the file opens as usual and the search is forgotten. A Guitar Pro file is compared with the song by its own title and artist, loosely; a PDF or
// text file has no reliable title, so the dialog just names the file. A song bundle (.mpak) does its own matching in openMpak.
// The marker lives in localStorage, so it survives the app being closed while the browser was in front.
// Drops and the file picker are never claimed here: those are deliberate and already know what they are for.
// Styles: the match dialog's, in design.css (.match-card, .match-sub).

import { PENDING_BROWSER_TARGET_KEY } from './webSearch.js';

export const PENDING_TTL_MS = 30 * 60 * 1000;
const ID = 'searchHandbackModal';
const CLOSE_MS = 150;
const GP_EXTENSIONS = ['gp', 'gp3', 'gp4', 'gp5', 'gpx'];
const CLAIMED_EXTENSIONS = [...GP_EXTENSIONS, 'pdf', 'txt'];
const STOP_WORDS = new Set(['the', 'a', 'an', 'in', 'of', 'and', 'by', 'for', 'on', 'to', 'no', 'nr', 'op', 'opus', 'number']);

/** The words of a title or artist that count when comparing: lower case, no accents, no bracketed notes, no filler. */
export function matchWords(text) {
    return String(text || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((w) => w && !STOP_WORDS.has(w));
}

/** True when two texts name the same thing loosely: one holds all the words of the other, or they share most of them. */
export function looselySame(a, b) {
    const wa = new Set(matchWords(a));
    const wb = new Set(matchWords(b));
    if (!wa.size || !wb.size) return false;
    const shared = [...wa].filter((w) => wb.has(w)).length;
    if (shared === 0) return false;
    if (shared === Math.min(wa.size, wb.size)) return true;
    return shared / (wa.size + wb.size - shared) >= 0.5;
}

/**
 * How a file's own title and artist compare with the song searched for:
 * 'match' (same title), 'mismatch' (both have a title and they differ), 'unknown' (the file has no title, or the artists clash).
 */
export function compareWithSong(found, wanted) {
    if (!matchWords(found?.title).length || !matchWords(wanted?.title).length) return 'unknown';
    if (!looselySame(found.title, wanted.title)) return 'mismatch';
    const bothArtists = matchWords(found.artist).length && matchWords(wanted.artist).length;
    if (bothArtists && !looselySame(found.artist, wanted.artist)) return 'unknown';
    return 'match';
}

/** The song a search was started for, while it is still wanted; null when there is none or it has run out. */
export function readPendingSearch(now = Date.now()) {
    try {
        const pending = JSON.parse(localStorage.getItem(PENDING_BROWSER_TARGET_KEY) || 'null');
        if (!pending?.songId || !pending?.timestamp) return null;
        if (now - pending.timestamp > PENDING_TTL_MS) {
            localStorage.removeItem(PENDING_BROWSER_TARGET_KEY);
            return null;
        }
        return pending;
    } catch {
        return null;
    }
}

const extensionOf = (name) => String(name || '').split('.').pop().toLowerCase();

/**
 * Asks whether a file belongs to the song. Resolves true to add it, false to open it without adding (or Escape).
 * @param {{fileName: string, song: {title: string, artist: string}, found: {title?: string|null, artist?: string|null}|null, verdict: 'match'|'mismatch'|'unknown'}} info
 */
export function confirmSongForFile({ fileName, song, found, verdict }) {
    return new Promise((resolve) => {
        document.getElementById(ID)?.remove();
        const modal = document.createElement('div');
        modal.id = ID;
        modal.className = 'theme-modal-backdrop';
        modal.innerHTML = `
    <div class="theme-modal-card match-card" role="dialog" aria-modal="true" aria-labelledby="searchHandbackTitle" aria-describedby="searchHandbackSub">
      <div class="p-3 pb-2">
        <h5 class="modal-title fs-6 fw-bold mb-1" id="searchHandbackTitle"></h5>
        <div class="small match-sub" id="searchHandbackSub"></div>
        <div class="small match-sub mt-2" id="searchHandbackFound"></div>
      </div>
      <div class="d-flex justify-content-end gap-2 p-3">
        <button type="button" class="btn btn-sm btn-theme-outline px-3" id="searchHandbackOther">Open without adding</button>
        <button type="button" class="btn btn-sm btn-theme-primary px-4" id="searchHandbackAdd">Add to song</button>
      </div>
    </div>`;
        const songText = [song.title, song.artist].filter(Boolean).join(' · ');
        modal.querySelector('#searchHandbackTitle').textContent = `Add this file to “${song.title}”?`;
        modal.querySelector('#searchHandbackSub').textContent = `You searched for a tab for ${songText}. “${fileName}” has just come in.`;
        const foundText = [found?.title, found?.artist].filter(Boolean).join(' · ');
        modal.querySelector('#searchHandbackFound').textContent = verdict === 'mismatch'
            ? `The file is titled ${foundText}, which does not look like this song.`
            : verdict === 'match' ? `The file is titled ${foundText}.` : '';
        if (!modal.querySelector('#searchHandbackFound').textContent) modal.querySelector('#searchHandbackFound').remove();

        const opener = document.activeElement;
        let done = false;
        const finish = (add) => {
            if (done) return;
            done = true;
            document.removeEventListener('keydown', onKey, true);
            modal.classList.add('is-closing');
            setTimeout(() => modal.remove(), CLOSE_MS);
            if (opener?.isConnected) opener.focus?.({ preventScroll: true });
            resolve(add);
        };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
        };
        modal.querySelector('#searchHandbackAdd').addEventListener('click', () => finish(true));
        modal.querySelector('#searchHandbackOther').addEventListener('click', () => finish(false));
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(modal);
        modal.style.display = 'flex';
        modal.classList.add('show');
        // A file that looks like another song starts on the safe answer
        modal.querySelector(verdict === 'mismatch' ? '#searchHandbackOther' : '#searchHandbackAdd')?.focus?.({ preventScroll: true });
    });
}

/**
 * Offers a file the OS handed to the app to the song a web search was started for.
 * @param {File} file
 * @returns {Promise<boolean>} true when the file was added to the song (the caller must not open it); false to open it as usual
 */
export async function claimForPendingSearch(file) {
    try {
        if (!file) return false;
        const ext = extensionOf(file.name);
        if (!CLAIMED_EXTENSIONS.includes(ext)) return false;   // a song bundle matches itself in openMpak
        const pending = readPendingSearch();
        if (!pending) return false;
        const song = { id: pending.songId, title: pending.title || '', artist: pending.artist || '' };

        let found = null;
        let verdict = 'unknown';
        if (GP_EXTENSIONS.includes(ext)) {
            const { detectFileMetadata } = await import('./utils/tuningUtils.js');
            const meta = await detectFileMetadata(file, file.name).catch(() => null);
            found = { title: meta?.title || null, artist: meta?.artist || null };
            verdict = compareWithSong(found, song);
        }
        const add = await confirmSongForFile({ fileName: file.name, song, found, verdict });
        if (!add) {
            // The user chose to just open it: stop asking for the rest of the window
            try { localStorage.removeItem(PENDING_BROWSER_TARGET_KEY); } catch {}
            return false;
        }

        const { attachTabToSong, openLibraryPath } = await import('./fileProviders.js');
        if (!(await attachTabToSong(file, song))) return false;   // it has said why; the file opens loose instead
        try { localStorage.removeItem(PENDING_BROWSER_TARGET_KEY); } catch {}
        await openLibraryPath(song.id).catch(() => {});
        return true;
    } catch (err) {
        console.warn('[searchHandback] could not offer the file to the song:', err);
        return false;
    }
}
