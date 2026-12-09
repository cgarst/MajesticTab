// folderFilesMenu.js
// Browse files in a song's or album's "…" menu (libraryModal.js), filled when the menu opens, in the desktop app with the library in a folder:
// shows the folder in Finder, File Explorer or the Linux file manager (the opener plugin's reveal, permission in
// capabilities/library-folder-reveal.json).
import { getFolderLibrary } from './folderLibraryPath.js';
import { isIOSDevice } from './utils/iosAudioUnlock.js';

const ITEM = 'folder-files-item';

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
    if (st.first && canBrowse(lib)) {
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
