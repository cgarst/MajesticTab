// folderLibraryPinsCopy.js
// The one-time copy of the old Classical pins into `_library/pins` (kept apart from folderLibraryPins.js, which never touches the device keys).
import { getFolderLibrary } from './folderLibraryPath.js';
import { refreshFolderPins } from './folderLibraryPins.js';

export const CLASSTAB_PINS_COPIED_KEY = 'majestictab_folderlib_classtab_copied';   // device-local done marker; in no backup or sync list
const safeStorage = () => { try { return globalThis.localStorage || null; } catch { return null; } };

/**
 * The first time the folder library runs: copies the old Classical pins (device key `majestictab_classtab_pins`) once into `_library/pins`, create-only. The marker is set only when nothing failed
 * and no file was unreadable, so a failed run is tried again at the next read. A failure never breaks the library (it only warns). The old key is left as it is. Returns true when the copy ran
 * and finished, false otherwise (no library here, already done, nothing to copy, or failed).
 */
export async function copyOldClasstabPinsOnce(lib = getFolderLibrary(), storage = safeStorage()) {
    if (!lib?.enabled || !storage) return false;
    try {
        if (storage.getItem(CLASSTAB_PINS_COPIED_KEY)) return false;
        const raw = storage.getItem('majestictab_classtab_pins');
        if (raw) {
            const report = await lib.copyClasstabPins(raw);
            if (!report || report.failed.length || report.unreadable.length) return false;
            await refreshFolderPins(lib);
        }
        storage.setItem(CLASSTAB_PINS_COPIED_KEY, String(Date.now()));
        return !!raw;
    } catch (err) { console.warn('The old Classical pins could not be copied:', err); return false; }
}
