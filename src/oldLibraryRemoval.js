// oldLibraryRemoval.js
// Settings, Data management, "Remove the old library" (decided 2026-11-28): after a finished conversion the old library stays untouched until the
// person removes it here, to free its space. Removed: the old library's tab and pack files, its audio files, its song records, recents and setlists,
// and its sync points. Kept: SoundFonts, the Classical tab archive, settings, and everything in the new library. After it Undo conversion is refused
// (the converted library is the only copy). The app no longer runs the old pack sync, so emptying the old library here never reaches a sync
// location (the earlier "no cloud sync set up" limit is lifted, decided 2026-11-28).

/** Whether the removal is offered: a finished conversion, and the old library not removed yet. */
export async function oldLibraryRemovable(lib) {
    if (!lib?.enabled) return false;
    const { conversionStatus } = await import('./storage/libraryConversion.js');
    const m = await conversionStatus((await lib.conversionContext()).kv);
    if (!m || m.state !== 'done') return false;
    if (!m.oldRemovedAt) return true;
    const left = await oldLibrarySize();   // a removal that stopped part way is offered again to finish
    return left.files + left.audio > 0;
}

/** What the old library takes up: its stored files and audio files (metadata only, no file is read). */
export async function oldLibrarySize() {
    const { getAllStoredFiles } = await import('./fileStore.js');
    const { listAudioFiles } = await import('./audioSync/audioFileStore.js');
    const files = await getAllStoredFiles().catch(() => []);
    const audio = await listAudioFiles().catch(() => []);
    const bytes = [...files, ...audio].reduce((n, f) => n + (Number(f.size) || 0), 0);
    return { files: files.length, audio: audio.length, bytes };
}

/** Removes the old library (see the header). Holds sync while it runs. Returns { ok } or { ok: false, reason }. */
export async function removeOldLibrary(lib) {
    if (!(await oldLibraryRemovable(lib))) return { ok: false, reason: 'not-offered' };
    const { isSyncRunning, holdSync } = await import('./autoSync.js');
    if (isSyncRunning()) return { ok: false, reason: 'sync-running' };
    return holdSync(async () => {
        const { clearAllStoredFiles } = await import('./fileStore.js');
        const { clearAllAudioFiles } = await import('./audioSync/audioFileStore.js');
        const { clearAllLibraryData } = await import('./libraryStore.js');
        const { clearAudioSync } = await import('./audioSync/syncStore.js');
        const { markOldLibraryRemoved } = await import('./storage/libraryConversion.js');
        // the mark first: if the removal stops part way, undo is already refused, and the row is offered again to finish
        await markOldLibraryRemoved((await lib.conversionContext()).kv);
        await clearAllStoredFiles();
        await clearAllAudioFiles();
        await clearAllLibraryData();
        clearAudioSync();
        return { ok: true };
    });
}
