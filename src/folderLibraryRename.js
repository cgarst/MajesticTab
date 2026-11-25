// folderLibraryRename.js
// The device-local part of a rename or move of a path song (flag on): the keys on this device that name the old path (stem levels and mutes, recording meta, video history, the
// resume position) are rewritten to the new path. They live in the one device-local entry (folderLibraryPlayer.js) and never leave the device. Pure over that entry.
import { deviceLocalKeys, deviceLocalGet, deviceLocalSet } from './folderLibraryPlayer.js';
import { rewriteDeviceKey } from './storage/pathMove.js';

/** Moves the device-local entries of every path inside `from` to the same place under `to`. Returns how many were moved. */
export function followDeviceLocal(from, to) {
    let n = 0;
    for (const k of deviceLocalKeys()) {
        const next = rewriteDeviceKey(k, from, to);
        if (next === null || next === k) continue;
        const v = deviceLocalGet(k);
        if (next && v && deviceLocalGet(next) === null) deviceLocalSet(next, v);
        deviceLocalSet(k, null);
        n++;
    }
    return n;
}
