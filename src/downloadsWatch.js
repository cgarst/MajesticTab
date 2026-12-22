// downloadsWatch.js
// Looking in the Downloads folder for the file a browser search was for. Desktop only, listed through Rust
// (src-tauri/src/downloads.rs). Phones get the file by share, Open with or the picker: Android lets no app see another's
// tab files, so audio is not watched there either. Nothing is read before the person has agreed here and the system has
// answered its own prompt.

import { AUDIO_EXTENSIONS } from './searchHandback.js';
import { isIOSDevice } from './utils/iosAudioUnlock.js';

export const WATCH_KEY = 'majestictab_downloads_watch';   // 'on' | 'off' | unset (not asked); this device only
const TAB_EXTENSIONS = ['gp', 'gp3', 'gp4', 'gp5', 'gpx', 'pdf', 'txt', 'mpak'];
const extensionsFor = (kind) => (kind === 'audio' ? AUDIO_EXTENSIONS : TAB_EXTENSIONS);
const ID = 'downloadsAccessModal';

const desktopInvoke = () => {
    if (typeof window === 'undefined' || /Android/i.test(navigator.userAgent) || isIOSDevice()) return null;
    const invoke = window.__TAURI__?.core?.invoke;
    return invoke ? (cmd, args) => invoke(cmd, args) : null;
};

export const canWatch = () => Boolean(desktopInvoke());
export const watchSetting = () => { try { return localStorage.getItem(WATCH_KEY); } catch { return null; } };
export const setWatchSetting = (on) => { try { localStorage.setItem(WATCH_KEY, on ? 'on' : 'off'); } catch { /* not kept */ } };
export const isWatching = () => canWatch() && watchSetting() === 'on';

/** Asks the system for access and resolves once it has answered, true when it was given. */
export async function requestDownloadsAccess() {
    // macOS holds this call until its prompt is answered
    return Boolean(await desktopInvoke()?.('downloads_access').catch(() => false));
}

const deniedText = 'MajesticTab has no access to Downloads. You can allow it in the system privacy settings.';

/** Turns watching on: the system's prompt, then the setting. Says why when it was refused. */
export async function enableWatch() {
    const ok = await requestDownloadsAccess();
    setWatchSetting(ok);
    if (!ok) { const { showToast } = await import('./utils/toast.js'); showToast(deniedText, 'info', 6000); }
    return ok;
}

/** The first search on this device: explains, then asks. Resolves when the person and the system have both answered. */
export function askToWatch() {
    if (!canWatch() || watchSetting()) return Promise.resolve();
    return new Promise((resolve) => {
        document.getElementById(ID)?.remove();
        const modal = document.createElement('div');
        modal.id = ID;
        modal.className = 'theme-modal-backdrop';
        modal.innerHTML = `
    <div class="theme-modal-card match-card" role="dialog" aria-modal="true" aria-labelledby="downloadsAccessTitle">
      <div class="p-3 pb-2">
        <h5 class="modal-title fs-6 fw-bold mb-1" id="downloadsAccessTitle">Find your downloads?</h5>
        <div class="small match-sub">MajesticTab can look in Downloads for the file you save and offer to add it to the song. Your computer may ask you to allow this.</div>
      </div>
      <div class="d-flex justify-content-end gap-2 p-3">
        <button type="button" class="btn btn-sm btn-theme-outline px-3" data-answer="no">Not now</button>
        <button type="button" class="btn btn-sm btn-theme-primary px-4" data-answer="yes">Continue</button>
      </div>
    </div>`;
        const finish = async (yes) => {
            document.removeEventListener('keydown', onKey, true);
            modal.remove();
            if (yes) await enableWatch(); else setWatchSetting(false);
            resolve();
        };
        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); } };
        modal.addEventListener('click', (e) => { const a = e.target.closest('[data-answer]'); if (a) finish(a.dataset.answer === 'yes'); });
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(modal);
        modal.style.display = 'flex';
        modal.classList.add('show');
        modal.querySelector('[data-answer="yes"]').focus({ preventScroll: true });
    });
}

/** One file as it is now: a new name, size or time is a new key. */
export const fileKey = (f) => `${f.name}|${f.size}|${f.modified}`;

/** The newest file that is not in `baseline`, not dismissed, and unchanged since the last look (so it has finished). */
export function newDownload(files, { baseline, dismissed, last }) {
    return files
        .filter((f) => f.size > 0 && !baseline.has(fileKey(f)) && !dismissed.has(fileKey(f)) && last.has(fileKey(f)))
        .sort((a, b) => b.modified - a.modified)[0] || null;
}

/** The files of this kind in Downloads: [{ id, name, size, modified }]. Empty unless access was given. */
export async function listDownloads(kind) {
    if (!isWatching()) return [];
    return desktopInvoke()('downloads_list', { extensions: extensionsFor(kind) });
}

export async function readDownload(item) {
    return new File([await desktopInvoke()('downloads_read', { name: item.name })], item.name);
}

/** The Downloads folder's path, for the desktop file dialog to start in. */
export const downloadsPath = () => desktopInvoke()?.('downloads_path').catch(() => null) ?? Promise.resolve(null);
