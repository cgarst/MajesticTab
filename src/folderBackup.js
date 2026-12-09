// folderBackup.js
// The folder the person chose as a sync location, and access to it. Two ways to reach a folder:
//   - browsers: the File System Access API (Chrome, Edge). The folder handle is kept in IndexedDB.
//   - desktop app: Tauri's native folder dialog and fs plugin. The folder path is kept in localStorage.
const DB_NAME = 'majestictab_backup_folder';
const STORE_NAME = 'handles';
const HANDLE_KEY = 'backupFolder';
const NATIVE_PATH_KEY = 'majestictab_backup_folder_path';

const hasBrowserPicker = () => typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
// Only registered in desktop builds; phones have no usable folder picker
const hasNativeFolders = () => typeof window !== 'undefined'
    && typeof window.__TAURI__?.dialog?.open === 'function'
    && typeof window.__TAURI__?.fs?.readDir === 'function';

export function isFolderBackupSupported() {
    return hasBrowserPicker() || hasNativeFolders();
}

const isNativeHandle = (handle) => handle?.kind === 'native-path';
const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;

// --- remembered folder ---

function openHandleDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function idbRequest(mode, run) {
    const db = await openHandleDb();
    try {
        return await new Promise((resolve, reject) => {
            const request = run(db.transaction(STORE_NAME, mode).objectStore(STORE_NAME));
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    } finally {
        db.close();
    }
}

function nativeHandle(path) {
    return { kind: 'native-path', path, name: baseName(path) };
}

/** The MajesticTab folder in iCloud Drive as a backup folder, or null when iCloud Drive is unavailable. */
export async function getIcloudBackupFolder() {
    const { getIcloudDriveRoot } = await import('./icloudDrive.js');
    const root = await getIcloudDriveRoot();
    return root ? { kind: 'native-path', path: root, name: 'iCloud Drive' } : null;
}

/** The previously chosen backup folder, or null. Access may still need re-granting. */
export async function getSavedBackupFolder() {
    if (hasNativeFolders()) {
        try {
            const path = localStorage.getItem(NATIVE_PATH_KEY);
            return path ? nativeHandle(path) : null;
        } catch (_) { return null; }
    }
    if (!hasBrowserPicker()) return null;
    try { return (await idbRequest('readonly', s => s.get(HANDLE_KEY))) || null; } catch (_) { return null; }
}

/** Ask the user for a backup folder and remember it. Must run from a click. Returns null if cancelled. */
export async function pickBackupFolder({ defaultPath } = {}) {
    if (hasNativeFolders()) {
        // recursive: lets the fs plugin reach the subfolders and files created inside the chosen folder
        const picked = await window.__TAURI__.dialog.open({
            directory: true,
            multiple: false,
            recursive: true,
            title: 'Choose a folder for MajesticTab backups',
            ...(defaultPath ? { defaultPath } : {})
        });
        if (!picked) return null;
        const path = Array.isArray(picked) ? picked[0] : picked;
        try { localStorage.setItem(NATIVE_PATH_KEY, path); } catch (_) {}
        return nativeHandle(path);
    }
    if (!hasBrowserPicker()) {
        throw new Error('This browser cannot open local folders. Use the desktop app, Chrome or Edge, or save a backup file instead.');
    }
    try {
        const handle = await window.showDirectoryPicker({ id: 'majestictab-backup', mode: 'readwrite' });
        await idbRequest('readwrite', s => s.put(handle, HANDLE_KEY));
        return handle;
    } catch (err) {
        if (err.name === 'AbortError') return null;
        throw err;
    }
}

/** 'granted' | 'prompt' | 'denied' without showing UI. */
export async function queryFolderPermission(handle) {
    if (isNativeHandle(handle)) {
        // Reachable means the fs scope survived the restart; a moved or unauthorized folder fails here
        try { return (await window.__TAURI__.fs.exists(handle.path)) ? 'granted' : 'prompt'; } catch (_) { return 'prompt'; }
    }
    return handle.queryPermission({ mode: 'readwrite' });
}

/** Re-grant access to a saved folder. Must run from a click when permission isn't already granted. */
export async function ensureFolderPermission(handle) {
    if ((await queryFolderPermission(handle)) === 'granted') return true;
    if (isNativeHandle(handle)) return Boolean(await pickBackupFolder({ defaultPath: handle.path }));
    return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
}
