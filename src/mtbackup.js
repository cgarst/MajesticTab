// mtbackup.js
// The .mtbackup file for the app: builds one from the library on this device and restores one into it.
// The format itself (the ZIP) is storage/mtbackup.js; this file is the part that knows the app's stores.
import { listSoundFonts, getSoundFontData, restoreSoundFontEntry } from './soundFontStore.js';
import { listClasstab, getClasstabData, restoreClasstabEntry } from './classtab/backup.js';
import { collectAllSettings, applyRestoredSettings, applyRestoredPreferences } from './backupRestore.js';
import { emptyLibraryDoc, toProfileDoc, fromProfileDoc } from './storage/libraryDocs.js';
import { writeBackup, openBackup, blobSource } from './storage/mtbackup.js';
import { openSpool } from './storage/spool.js';
import { getFolderLibrary } from './folderLibraryPath.js';

/**
 * Builds a .mtbackup of the library, SoundFonts, Classical tabs and settings on this device.
 * Resolves to { blob, filename, summary, treeSkipped, release }, where `treeSkipped` lists library files left out.
 */
export async function createMtBackup({ onProgress = () => {}, shouldStop = () => false } = {}) {
    const folderLib = getFolderLibrary();
    if (!folderLib?.enabled) throw new Error('There is no library on this device to back up.');
    // The library's files go to temporary files as they are read, so a large library is not held in memory
    const spool = await openSpool();
    try {
        // Files kept in the cloud are read into the backup (Cancel stops it whole)
        const got = await folderLib.backupTree({ keep: (path, bytes) => spool.put(path, new Blob([bytes])), onProgress, shouldStop });

        onProgress({ phase: 'soundfonts', current: 0, total: 0 });
        const fonts = await listSoundFonts();
        const soundFonts = [];
        for (const f of fonts) {
            const data = await getSoundFontData(f.id);
            if (data) soundFonts.push({ ...f, data: new Uint8Array(data) });
        }
        const classtab = [];
        for (const c of await listClasstab()) {
            const data = await getClasstabData();
            if (data) classtab.push({ id: c.id, name: c.name || 'classtab.zip', data: new Uint8Array(data) });
        }

        onProgress({ phase: 'writing', current: 0, total: 0 });
        const now = Date.now();
        const blob = await writeBackup({
            libraryDoc: emptyLibraryDoc({ now }),
            profileDoc: toProfileDoc({ settings: collectAllSettings(), soundFonts: fonts }, { now }),
            soundFonts, classtab, tree: { device: got.device, files: got.files }, now,
        });
        return {
            blob,
            filename: `MajesticTab-backup-${new Date(now).toISOString().slice(0, 10)}.mtbackup`,
            summary: { soundFonts: soundFonts.length, treeFiles: got.files.length },
            treeSkipped: got.skipped,
            /** Frees the temporary files behind `blob`. Call it once the blob is saved. */
            release: () => spool.release(),
        };
    } catch (err) {
        await spool.release();
        throw err;
    }
}

/** What a backup holds, for the screen that asks before restoring. Does not change anything. */
export async function inspectMtBackup(file) {
    const b = await openBackup(blobSource(file));
    const h = b.header;
    return { exportedAt: h.exportedAt, appVersion: h.appVersion || '', ...h.summary, missing: b.missing };
}

const asBuffer = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);

/**
 * Restores a .mtbackup into this device: adds what is missing and leaves what is here alone. The settings in the
 * backup are applied. Resolves to { soundFonts, missing, tree?, treeSkipped? }.
 */
export async function restoreMtBackup(file, { onProgress = () => {} } = {}) {
    const b = await openBackup(blobSource(file));
    const profile = b.header.profile ? fromProfileDoc(b.header.profile) : { settings: {}, soundFonts: [] };
    const result = { soundFonts: 0, missing: b.missing };

    applyRestoredSettings(profile.settings);
    for (const entry of b.soundFonts) {
        const item = { id: entry.id, name: entry.name, size: entry.size, addedAt: entry.addedAt, fetchData: async () => asBuffer(await b.read(entry)) };
        if (await restoreSoundFontEntry(item, { wipe: false })) result.soundFonts++;
    }
    for (const entry of b.classtab) {
        await restoreClasstabEntry({ id: entry.id, name: entry.name, fetchData: async () => asBuffer(await b.read(entry)) }, { wipe: false });
    }
    // Library files are only created (nothing is replaced); where this device keeps no library they are left in the file
    if (b.tree.length) {
        const folderLib = getFolderLibrary();
        if (folderLib?.enabled) {
            onProgress({ phase: 'tree', current: 0, total: b.tree.length });
            result.tree = await folderLib.restoreTree(b.tree, (entry) => b.readTree(entry), { onProgress, chunks: (entry) => b.chunks(entry) });
        } else result.treeSkipped = b.tree.length;
    }
    applyRestoredPreferences();
    return result;
}
