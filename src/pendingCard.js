// pendingCard.js
// The card for a search that is waiting in the browser (searchHandback.js): take the file by choosing it, by a link, or from
// Downloads (downloadsWatch.js). A dialog that is already waiting for the file (bulkFill/guideTarget.js) has its own
// buttons, so the card then shows only a file it has found. Styles: .pending-card in design.css.

import { openInBrowser } from './webSearch.js';
import { PENDING_EVENT, PENDING_TTL_MS, readPendingSearch, startPendingSearch, clearPendingSearch, addForSearch, compareFile, confirmSongForFile, fitsSearch } from './searchHandback.js';
import { GUIDE_EVENT, hasGuideTarget, claimForGuide, claimUrlForGuide } from './bulkFill/guideTarget.js';
import { askToWatch, isWatching, listDownloads, readDownload, downloadsPath, newDownload, fileKey } from './downloadsWatch.js';
import { showToast } from './utils/toast.js';
import { isIOSDevice } from './utils/iosAudioUnlock.js';
import { openFileInput } from './utils/iosPick.js';

const ID = 'pendingCard';
const POLL_MS = 2000;

let timer = null;
let expiry = null;
let found = null;      // the download on offer
let busy = false;
let looking = false;
let last = new Set();  // the keys seen at the previous look
let dismissed = new Set();
let watched = 0;       // the search these belong to (its timestamp)

/**
 * Opens a search in the browser and remembers what it is for. The first time on a device, Downloads access is asked
 * before the browser opens, so it does not cover the question.
 */
export async function searchInBrowser(url, search) {
    const kind = search.kind === 'audio' ? 'audio' : 'tab';
    await askToWatch();
    // Searching again for the same thing keeps the first look, so a file already saved is still found
    const before = readPendingSearch();
    let baseline = before?.kind === kind && before.songId === (search.songId || null) && before.part === (search.part || 'original') ? before.baseline : null;
    try { baseline ||= isWatching() ? (await listDownloads(kind)).map(fileKey) : null; } catch { /* no watching this time */ }
    startPendingSearch({ ...search, kind, url, baseline });
    await openInBrowser(url);
}

function stopWatching() {
    clearInterval(timer);
    timer = null;
}

async function look() {
    const pending = readPendingSearch();
    if (!pending?.baseline) { sync(); return; }
    if (looking || found || busy) return;
    looking = true;
    try {
        const kind = pending.kind === 'audio' ? 'audio' : 'tab';
        const files = await listDownloads(kind);
        const next = newDownload(files, { baseline: new Set(pending.baseline), dismissed, last });
        last = new Set(files.map(fileKey));
        if (next && readPendingSearch()?.timestamp === pending.timestamp) { found = next; render(); }
    } catch (err) {
        console.warn('[pendingCard] could not look in Downloads:', err);
        stopWatching();
    } finally {
        looking = false;
    }
}

/** Matches the card and the watch to what is waiting now. */
function sync() {
    const pending = readPendingSearch();
    if ((pending?.timestamp || 0) !== watched) {
        watched = pending?.timestamp || 0;
        found = null;
        last = new Set();
        dismissed = new Set();
    }
    clearTimeout(expiry);
    if (pending) expiry = setTimeout(sync, pending.timestamp + PENDING_TTL_MS - Date.now() + 100);
    if (pending?.baseline && isWatching()) timer ||= setInterval(look, POLL_MS);
    else stopWatching();
    render();
}

function render() {
    const pending = readPendingSearch();
    let card = document.getElementById(ID);
    if (!pending || (hasGuideTarget() && !found)) { card?.remove(); return; }
    if (!card) {
        card = document.createElement('div');
        card.id = ID;
        card.className = 'pending-card';
        card.setAttribute('role', 'region');
        card.setAttribute('aria-label', 'Waiting for a file');
        card.addEventListener('click', onClick);
        document.body.appendChild(card);
    }
    const audio = pending.kind === 'audio';
    const song = [pending.title, pending.artist].filter(Boolean).join(' · ');
    const button = (act, text, primary = false) => `<button type="button" class="btn btn-sm ${primary ? 'btn-theme-primary' : 'btn-theme-outline'}" data-act="${act}" ${busy ? 'disabled' : ''}>${text}</button>`;
    card.innerHTML = `
      <div class="pending-title" role="status"></div>
      <div class="pending-sub"></div>
      <div class="pending-actions">${found
        ? button('add', 'Add to song', true) + button('dismiss', 'Not this one')
        : button('choose', 'Choose file', true) + button('link', 'Paste link') + (pending.url ? button('again', 'Open browser again') : '')}${button('cancel', 'Cancel')}</div>`;
    card.querySelector('.pending-title').textContent = found ? `Found “${found.name}”` : audio ? 'Waiting for the audio' : 'Waiting for the tab';
    card.querySelector('.pending-sub').textContent = song;
}

/** Takes a file for the waiting search. A tab whose own title is another song's is asked about first. */
async function take(file) {
    const pending = readPendingSearch();
    if (!pending) return;
    const audio = pending.kind === 'audio';
    if (!fitsSearch(file.name, audio ? 'audio' : 'tab', { picked: true })) {
        showToast(`“${file.name}” is not ${audio ? 'an audio' : 'a tab'} file`, 'warning', 4000);
        return;
    }
    if (!audio) {
        const song = { id: pending.songId, title: pending.title, artist: pending.artist };
        const match = await compareFile(file, song);
        if (match.verdict === 'mismatch' && !(await confirmSongForFile({ fileName: file.name, song, ...match }))) return;
    }
    // A dialog waiting for this file moves on by itself
    if (await claimForGuide(file)) { clearPendingSearch(); return; }
    await addForSearch(file, pending);
}

async function choose() {
    const tauri = window.__TAURI__;
    if (tauri?.dialog?.open && tauri?.fs?.readFile && !/Android/i.test(navigator.userAgent) && !isIOSDevice()) {
        const picked = await tauri.dialog.open({ multiple: false, title: 'Choose the downloaded file', defaultPath: (await downloadsPath()) || undefined });
        const path = Array.isArray(picked) ? picked[0] : picked;
        if (path) await take(new File([await tauri.fs.readFile(path)], path.split(/[\\/]/).pop() || 'file'));
        return;
    }
    // Phones grey out types they do not know when a filter is given, so none is
    const input = document.createElement('input');
    input.type = 'file';
    input.addEventListener('change', () => { const file = input.files?.[0]; if (file) run(() => take(file)); }, { once: true });
    openFileInput(input);
}

async function addLink(address) {
    const text = String(address || '').trim();
    const pending = readPendingSearch();
    if (!text || !pending) return;
    if (await claimUrlForGuide(text)) return;
    if (pending.kind === 'audio') {
        const { requestAudio } = await import('./audioSync/serviceAudio.js');
        const out = await requestAudio(text);
        if (!out.file) { showToast('Choose a direct link to an audio file.', 'warning'); return; }
        out.file.sourceUrl ||= text;
        await take(out.file);
        return;
    }
    const { openTabFromUrl } = await import('./fileProviders.js');
    await openTabFromUrl(text, { songId: pending.songId, targetSong: { id: pending.songId }, fetchOnly: true });
}

async function run(action) {
    busy = true;
    render();
    try { await action(); } catch (err) {
        console.warn('[pendingCard]', err);
        showToast(err?.message || 'Could not add that file', 'error');
    } finally {
        busy = false;
        sync();
    }
}

async function onClick(e) {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const pending = readPendingSearch();
    if (act === 'cancel') clearPendingSearch();
    else if (act === 'dismiss') { dismissed.add(fileKey(found)); found = null; render(); }
    else if (act === 'again' && pending?.url) await openInBrowser(pending.url);
    else if (act === 'add') { const item = found; await run(async () => { await take(await readDownload(item)); found = null; }); }
    else if (act === 'choose') await choose().catch((err) => { console.warn('[pendingCard]', err); showToast('Could not read that file', 'error'); });
    else if (act === 'link') {
        const { openThemedInputModal } = await import('./libraryModal.js');
        openThemedInputModal({ title: 'Paste a link', icon: 'bi-link-45deg', inputLabel: 'Web address', placeholder: 'Address of the file', confirmText: 'Add', onConfirm: (text) => run(() => addLink(text)) });
    }
}

export function initPendingCard() {
    window.addEventListener(PENDING_EVENT, sync);
    window.addEventListener(GUIDE_EVENT, render);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { sync(); look(); } });
    sync();
}
