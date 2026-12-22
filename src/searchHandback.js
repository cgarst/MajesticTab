// searchHandback.js
// The way back from a web search. A search that opens the system browser leaves a marker (tab or audio, the song, the time;
// startPendingSearch). A matching file that then comes in (Open with, a share sheet, a drop) within PENDING_TTL_MS is
// offered to that song: the user confirms, or chooses to leave it, and the search is forgotten. pendingCard.js shows the
// wait and takes a picked, linked or downloaded file for it. A Guitar Pro file is compared with the song by its own title and artist, loosely; a PDF or
// text file has no reliable title, so the dialog just names the file. A song bundle (.mpak) does its own matching in openMpak.
// The marker lives in localStorage, so it survives the app being closed while the browser was in front.
// Styles: the match dialog's, in design.css (.match-card, .match-sub).

import { PENDING_BROWSER_TARGET_KEY } from './webSearch.js';

export const PENDING_TTL_MS = 30 * 60 * 1000;
export const PENDING_EVENT = 'majestictab:pending-search';
export const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'wav'];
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
        if (!(pending?.songId || pending?.playerKey) || !pending?.timestamp) return null;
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

export const isAudioName = (name) => AUDIO_EXTENSIONS.includes(extensionOf(name));

/** True when a file can be what the search was for. A song bundle matches itself in openMpak, except when picked for the song. */
export const fitsSearch = (name, kind, { picked = false } = {}) => (kind === 'audio'
    ? isAudioName(name)
    : CLAIMED_EXTENSIONS.includes(extensionOf(name)) || (picked && extensionOf(name) === 'mpak'));

const announce = () => { try { globalThis.dispatchEvent?.(new CustomEvent(PENDING_EVENT)); } catch { /* no events here (tests) */ } };

/** Remembers what a search in the browser was for. `baseline` is what Downloads already held (downloadsWatch.js). */
export function startPendingSearch({ kind = 'tab', songId = null, title = '', artist = '', part = 'original', playerKey = null, url = '', baseline = null }) {
    if (!songId && !playerKey) return;
    try {
        localStorage.setItem(PENDING_BROWSER_TARGET_KEY, JSON.stringify({ kind, songId, title, artist, part, playerKey, url, baseline, timestamp: Date.now() }));
    } catch { /* storage full: the file can still be chosen by hand */ }
    announce();
}

export function clearPendingSearch() {
    try { localStorage.removeItem(PENDING_BROWSER_TARGET_KEY); } catch { /* nothing kept */ }
    announce();
}

/**
 * Asks whether a file belongs to the song. Resolves true to add it, false to open it without adding (or Escape).
 * @param {{fileName: string, song: {title: string, artist: string}, found: {title?: string|null, artist?: string|null}|null, verdict: 'match'|'mismatch'|'unknown'}} info
 */
export function confirmSongForFile({ fileName, song, found, verdict, kind = 'tab' }) {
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
        <button type="button" class="btn btn-sm btn-theme-outline px-3" id="searchHandbackOther">${kind === 'audio' ? 'Choose another song' : 'Open without adding'}</button>
        <button type="button" class="btn btn-sm btn-theme-primary px-4" id="searchHandbackAdd">Add to song</button>
      </div>
    </div>`;
        const songText = [song.title, song.artist].filter(Boolean).join(' · ');
        modal.querySelector('#searchHandbackTitle').textContent = `Add this file to “${song.title}”?`;
        modal.querySelector('#searchHandbackSub').textContent = `You searched for ${kind === 'audio' ? 'audio' : 'a tab'} for ${songText}. “${fileName}” has just come in.`;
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

/** The song's own words for a tab file, compared with the song searched for. */
export async function compareFile(file, song) {
    if (!GP_EXTENSIONS.includes(extensionOf(file.name))) return { found: null, verdict: 'unknown' };
    const { detectFileMetadata } = await import('./utils/tuningUtils.js');
    const meta = await detectFileMetadata(file, file.name).catch(() => null);
    const found = { title: meta?.title || null, artist: meta?.artist || null };
    return { found, verdict: compareWithSong(found, song) };
}

/**
 * Adds a file to what the search was for. Audio for the open song goes through Edit sounds, which also maps and splits it.
 * @returns {Promise<boolean>} true when the file was taken
 */
export async function addForSearch(file, pending, { open = false } = {}) {
    if (pending.kind === 'audio') {
        const { addAudioForSong } = await import('./incomingAudio.js');
        const added = await addAudioForSong(file, { id: pending.songId, playerKey: pending.playerKey }, pending.part);
        if (added) clearPendingSearch();
        return added;
    }
    const { attachTabToSong, openLibraryPath } = await import('./fileProviders.js');
    if (!(await attachTabToSong(file, { id: pending.songId }))) return false;   // it has said why
    clearPendingSearch();
    if (open) await openLibraryPath(pending.songId).catch(() => {});
    return true;
}

/**
 * Offers a file the OS handed to the app, or one dropped on it, to what a web search was started for.
 * @param {File} file
 * @returns {Promise<boolean>} true when the file was added (the caller must not open it); false to handle it as usual
 */
export async function claimForPendingSearch(file) {
    try {
        if (!file) return false;
        const pending = readPendingSearch();
        const kind = pending?.kind === 'audio' ? 'audio' : 'tab';
        if (!pending || !fitsSearch(file.name, kind)) return false;
        const song = { id: pending.songId, title: pending.title || '', artist: pending.artist || '' };
        const { found, verdict } = kind === 'tab' ? await compareFile(file, song) : { found: null, verdict: 'unknown' };
        if (!(await confirmSongForFile({ fileName: file.name, song, found, verdict, kind }))) {
            clearPendingSearch();   // the user chose otherwise: stop asking for the rest of the window
            return false;
        }
        return await addForSearch(file, pending, { open: kind === 'tab' });   // on failure the file opens loose instead
    } catch (err) {
        console.warn('[searchHandback] could not offer the file to the song:', err);
        return false;
    }
}
