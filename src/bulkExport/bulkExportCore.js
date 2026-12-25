// bulkExportCore.js
// Hands an exported file to the player: the system's save screen in the apps, else the browser's save picker or a download.

import { isIOSDevice } from '../utils/iosAudioUnlock.js';
import { hasAndroidSave, saveViaAndroid } from '../utils/androidSave.js';
import { hasIosSave, saveViaFiles } from '../utils/iosSave.js';
import { showToast } from '../utils/toast.js';

/**
 * Resolve standard MIME type for export formats.
 */
export function getMimeType(filename, defaultType = '') {
    const ext = String(filename || '').split('.').pop()?.toLowerCase();
    if (ext === 'csv') return 'text/csv';
    if (ext === 'zip') return 'application/zip';
    if (ext === 'pdf') return 'application/pdf';
    if (ext === 'txt') return 'text/plain';
    return defaultType || 'application/octet-stream';
}

/**
 * Format bytes into human-readable string.
 */
export function formatBytes(bytes, decimals = 1) {
    if (!bytes || bytes <= 0) return '0 B';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

const safeName = (str) => String(str || '').replace(/[/\\?%*:|"<>]/g, '_').replace(/\s+/g, ' ').trim() || 'Untitled';

/** The phone and tablet apps' own save screen. Resolves true when saved, false when cancelled or when it failed (with a notice). */
async function saveInPhoneApp(files, label) {
    try {
        const outcome = await (hasAndroidSave() ? saveViaAndroid(files) : saveViaFiles(files));
        if (outcome !== 'saved') return false;
        showToast(`Saved ${label}`, 'success');
        return true;
    } catch (err) {
        console.warn('[Export] Could not save:', err);
        showToast(`Could not save ${label}`, 'error');
        return false;
    }
}

const inPhoneApp = () => hasAndroidSave() || (isIOSDevice() && hasIosSave());

/** Saves several files at once: one screen for all of them in the phone apps. */
export async function saveFilesTogether(files) {
    if (files.length === 1) return saveOrDownloadBlob(files[0], files[0].name);
    if (inPhoneApp()) return saveInPhoneApp(files, `${files.length} files`);
    for (const file of files) {
        if (!(await saveOrDownloadBlob(file, file.name))) return false;
    }
    return true;
}

/**
 * Saves a Blob through the platform's appropriate channel:
 * - Android, iPhone and iPad apps: the system's save screen
 * - Desktop app: native file save dialog
 * - Browser: its save picker, else a download
 */
export async function saveOrDownloadBlob(blobOrFile, filename) {
    // 1. Phone and tablet apps
    if (inPhoneApp()) {
        const file = new File([blobOrFile], filename, { type: blobOrFile.type || getMimeType(filename) });
        return saveInPhoneApp(file, filename);
    }

    // 2. Desktop Tauri: Native file save dialog
    if (typeof window !== 'undefined' && window.__TAURI__?.dialog?.save && window.__TAURI__?.fs?.writeFile && !/Android/i.test(navigator.userAgent)) {
        try {
            const path = await window.__TAURI__.dialog.save({ defaultPath: filename });
            if (!path) return false;
            await window.__TAURI__.fs.writeFile(path, new Uint8Array(await blobOrFile.arrayBuffer()));
            showToast(`Saved to ${path}`, 'success');
            return true;
        } catch (e) {
            console.warn('[BulkExport] Native save failed, using browser download:', e);
        }
    }

    // 3. Modern desktop browsers: File System Access save picker (falls back if user gesture expired)
    if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
        try {
            const handle = await window.showSaveFilePicker({ suggestedName: filename });
            const writable = await handle.createWritable();
            await blobOrFile.stream().pipeTo(writable);
            showToast(`Saved ${filename}`, 'success');
            return true;
        } catch (e) {
            if (e?.name === 'AbortError') return false;
            if (e?.name !== 'SecurityError') console.warn('[BulkExport] Save picker failed, using browser download:', e);
        }
    }

    // 4. Fallback: browser download link
    if (typeof document === 'undefined') return false;

    const link = document.createElement('a');
    link.href = URL.createObjectURL(blobOrFile);
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    showToast(`Exported ${filename}`, 'success');
    return true;
}
