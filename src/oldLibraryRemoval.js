// oldLibraryRemoval.js
// Settings, Data management, "Remove the old library" (decided 2026-11-28): after a finished conversion the old library stays untouched until the
// person removes it here, to free its space. Removed: the old library's tab and pack files, its audio files, its song records, recents and setlists,
// and its sync points. Kept: SoundFonts, the Classical tab archive, settings, and everything in the new library. After it Undo conversion is refused
// (the converted library is the only copy). The app no longer runs the old pack sync, so emptying the old library here never reaches a sync
// location (the earlier "no cloud sync set up" limit is lifted, decided 2026-11-28).
// Decided 2026-11-30: the app keeps nothing in the old databases once the library is converted. Its SoundFonts live in the library folder
// (soundFontStore.js); any font still in the old store is moved there first and checked, and only then are the three old databases deleted whole
// (majestictab_db, majestictab_audio, majestictab_syncpoints), so their files go and the space is really freed (clearing records left the files at
// full size). A removal that could not delete a database is offered again to finish.

const OLD_DATABASES = ['majestictab_db', 'majestictab_audio', 'majestictab_syncpoints'];

/** The old databases this browser holds (a set of names), or null when it cannot say (then each is read, which may make it again, empty). */
async function existingDatabases() {
    try { return typeof indexedDB?.databases === 'function' ? new Set((await indexedDB.databases()).map((d) => d.name)) : null; } catch { return null; }
}

/** Whether the removal is offered: a finished conversion, and the old library not removed yet (or something of it left). */
export async function oldLibraryRemovable(lib) {
    if (!lib?.enabled) return false;
    const { conversionStatus } = await import('./storage/libraryConversion.js');
    const m = await conversionStatus((await lib.conversionContext()).kv);
    if (!m || m.state !== 'done') return false;
    if (!m.oldRemovedAt) return true;
    const left = await oldLibrarySize();   // a removal that stopped part way is offered again to finish
    return left.files + left.audio + left.fonts + left.records > 0;
}

/** What the old library holds: its stored files, audio files, SoundFonts and sync point records (metadata only, no file is read). A database that is not there is not opened. */
export async function oldLibrarySize() {
    const names = await existingDatabases();
    const has = (n) => !names || names.has(n);
    const files = has('majestictab_db') ? await (await import('./fileStore.js')).getAllStoredFiles().catch(() => []) : [];
    const fonts = has('majestictab_db') ? await (await import('./soundFontStore.js')).listOldStoreFonts().catch(() => []) : [];
    const audio = has('majestictab_audio') ? await (await import('./audioSync/audioFileStore.js')).listAudioFiles().catch(() => []) : [];
    let records = 0;
    if (has('majestictab_syncpoints')) {
        try { const r = await import('./audioSync/syncRecordStore.js'); await r.initSyncRecordStore(); for (let i = 0; i < r.recordStorage.length; i++) if (r.isSyncRecordKey(r.recordStorage.key(i))) records++; } catch { records = 0; }
    }
    const bytes = [...files, ...audio, ...fonts].reduce((n, f) => n + (Number(f.size) || 0), 0);
    return { files: files.length, audio: audio.length, fonts: fonts.length, records, bytes };
}

/** Removes the old library (see the header). Holds sync while it runs. Returns { ok } or { ok: false, reason }. */
export async function removeOldLibrary(lib) {
    if (!(await oldLibraryRemovable(lib))) return { ok: false, reason: 'not-offered' };
    const { isSyncRunning, holdSync } = await import('./autoSync.js');
    if (isSyncRunning()) return { ok: false, reason: 'sync-running' };
    return holdSync(async () => {
        const { markOldLibraryRemoved } = await import('./storage/libraryConversion.js');
        // the SoundFonts first: any still in the old store go into the library folder, and each must be there before the database goes
        const sf = await import('./soundFontStore.js');
        const st = (await lib.conversionContext())?.store;
        if (!st) return { ok: false, reason: 'the library could not be opened' };
        const names = await existingDatabases();
        if (!names || names.has('majestictab_db')) {
            await sf.moveOldFontsOnce(st);
            const { fontMetaPath } = await import('./storage/librarySettings.js');
            for (const f of await sf.listOldStoreFonts()) {
                if (f.inCloud) continue;
                if (!(await st.stat(fontMetaPath(f.id)))) return { ok: false, reason: `the SoundFont ${f.name} could not be moved into your library folder, so nothing was removed` };
            }
        }
        // the mark first: if the removal stops part way, undo is already refused, and the row is offered again to finish
        await markOldLibraryRemoved((await lib.conversionContext()).kv);
        const { deleteMainDatabase } = await import('./fileStore.js');
        const { deleteAudioDatabase } = await import('./audioSync/audioFileStore.js');
        const { deleteSyncRecordDatabase } = await import('./audioSync/syncRecordStore.js');
        // whole databases, so their files go and the space is really freed
        const results = [await deleteMainDatabase(), await deleteAudioDatabase(), await deleteSyncRecordDatabase()];
        if (results.some((ok) => ok === false)) return { ok: false, reason: 'a database could not be deleted' };
        return { ok: true };
    });
}
