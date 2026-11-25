// folderLibraryResume.js
// The resume position (bar or page, scroll) of a path song opened from Recents, with the folder library flag on. It is device-local and keyed by path, in the same
// device-local entry as the stem levels (`majestictab_folderlib_device`, in no backup or sync list), NOT in the `_library/recents` file: settings never sync.
import { deviceLocalGet, deviceLocalSet } from './folderLibraryPlayer.js';
import { activePathId } from './folderLibraryPath.js';

const key = (path) => `resume_${path}`;

/** Saves the position of the open path song. Returns true when it was a path song (the caller then skips the old recents record), false otherwise. */
export function saveFolderResume({ lastBar, totalBars, positionUnit = null, scrollRatio = null } = {}, path = activePathId()) {
    if (!path) return false;
    if (!lastBar && !totalBars) return true;
    const cur = readFolderResume(path) || {};
    const next = { ...cur };
    if (lastBar) next.lastBar = lastBar;
    if (totalBars) next.totalBars = totalBars;
    if (positionUnit) next.positionUnit = positionUnit;
    if (typeof scrollRatio === 'number' && !Number.isNaN(scrollRatio)) next.scrollRatio = scrollRatio;
    else if (positionUnit === 'page' && scrollRatio === null) delete next.scrollRatio;
    deviceLocalSet(key(path), JSON.stringify(next));
    return true;
}

/** The saved position of a path: { lastBar, totalBars, positionUnit?, scrollRatio? } or null. */
export function readFolderResume(path) {
    try { const v = JSON.parse(deviceLocalGet(key(path)) || 'null'); return v && typeof v === 'object' ? v : null; } catch { return null; }
}
