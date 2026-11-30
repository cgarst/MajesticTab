// folderFilesMenu.js
// Where a folder library song's files are, and Browse files:
//   - the song row's cloud icon when this device syncs (cloudStateHtml): a cloud with a down arrow while the song is in the cloud (at least one of its
//     files is in the cloud only); nothing once it is downloaded. Opening a song downloads all of it (folderLibrary.downloadSong), so a song is not left
//     partly here. Song details are always here; the state is about the files that can stay in the cloud (recordings, scores, packs,
//     book PDFs; onlineOnly.js)
//   - Browse files in a song's or album's "…" menu (libraryModal.js), filled when the menu opens, in the desktop app with the library in a folder, once
//     every file is downloaded: shows the folder in Finder, File Explorer or the Linux file manager (the opener plugin's reveal, permission in
//     capabilities/library-folder-reveal.json)
import { getFolderLibrary } from './folderLibraryPath.js';
import { isIOSDevice } from './utils/iosAudioUnlock.js';

const ITEM = 'folder-files-item';

/** What a song's files state says ({ here, inCloud, total }): Downloaded or In <cloud>; null when there is nothing to say (no sync, or no file that can stay in the cloud). */
export function filesStatusText(st, where = 'your cloud') {
    if (!st || st.cloud === false || !st.total) return null;
    return st.inCloud ? `In ${where}` : 'Downloaded';
}

const escapeAttr = (t) => String(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** The song row's icon for a song's files state (folderLibrary.filesStateNow): a cloud with a down arrow while it is in the cloud, labelled; '' once it is downloaded or when there is nothing to say. `where`: the cloud's name. */
export function cloudStateHtml(st, where = 'your cloud') {
    const text = filesStatusText(st, where);
    if (!text || !st.inCloud) return '';
    return `<span class="song-cloud-state" role="img" title="${escapeAttr(text)}" aria-label="${escapeAttr(text)}"><i class="bi-cloud-arrow-down" aria-hidden="true"></i></span>`;
}

/** Can this device show a folder in its file manager? The desktop app with the library in a folder on disk. */
function canBrowse(lib) {
    const tauri = globalThis.window?.__TAURI__;
    if (!tauri?.core?.invoke || isIOSDevice() || /Android/i.test(globalThis.navigator?.userAgent || '')) return false;
    return lib.place?.()?.kind === 'folder' && Boolean(lib.place().root);
}

const li = (child) => { const l = document.createElement('li'); l.className = ITEM; l.appendChild(child); return l; };

/** Fills the menu around `slot` (an empty, hidden <li data-files-path>) for the folder it names. Safe to call on every open. */
export async function fillFolderFilesMenu(slot) {
    const lib = getFolderLibrary();
    const prefix = slot?.dataset?.filesPath;
    if (!lib?.enabled || !prefix || typeof lib.folderFiles !== 'function') return;
    let st;
    try { st = await lib.folderFiles(prefix); } catch { st = null; }
    slot.parentElement?.querySelectorAll(`.${ITEM}`).forEach((n) => n.remove());
    if (!st) return;
    const items = [];
    if (!st.inCloud && st.first && canBrowse(lib)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'dropdown-item small';
        b.textContent = 'Browse files';
        b.addEventListener('click', (e) => { e.stopPropagation(); browseFolder(lib, st.first); });
        items.push(li(b));
    }
    slot.before(...items);
}

/** Shows the folder in the file manager: an entry inside it is revealed, so the folder opens with its files listed. */
async function browseFolder(lib, first) {
    const root = String(lib.place().root).replace(/[\\/]+$/, '');
    const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
    const path = `${root}${sep}${first.split('/').join(sep)}`;
    try { await globalThis.window.__TAURI__.core.invoke('plugin:opener|reveal_item_in_dir', { paths: [path] }); }
    catch (err) {
        console.warn('[library] the folder could not be shown', err);
        const { showToast } = await import('./utils/toast.js');
        showToast('The folder could not be shown.', 'error');
    }
}
