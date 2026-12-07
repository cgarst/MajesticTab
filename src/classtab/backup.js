// classtab/backup.js
// The Classical tab archive (the ZIP kept in its own IndexedDB) as a backup item.

import { getArchiveBackupMeta, getArchiveBytes, installArchive, removeArchive, hasArchive } from './archive.js';
import { base64ToArrayBuffer } from '../fileStore.js';

export { getArchiveBackupMeta as getClasstabMeta };

/** Meta for the installed archive as a list (empty when none is installed). */
export async function listClasstab() {
    const meta = await getArchiveBackupMeta();
    return meta ? [meta] : [];
}

export async function getClasstabData() {
    const bytes = await getArchiveBytes();
    if (!bytes) return null;
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/** @returns {Promise<boolean>} true if installed (merge keeps an archive already on the device) */
export async function restoreClasstabEntry(item, { wipe = false } = {}) {
    if (!wipe && await hasArchive()) return false;
    try {
        const data = item.fetchData ? await item.fetchData() : base64ToArrayBuffer(item.dataBase64);
        item.dataBase64 = null;
        await installArchive(new Uint8Array(data));
        return true;
    } catch (e) {
        console.warn('[Classtab] Could not restore the archive:', e);
        return false;
    }
}

export async function deleteClasstab() {
    await removeArchive();
}
