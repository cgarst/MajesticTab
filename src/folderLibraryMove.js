// folderLibraryMove.js
// The references a rename or move of a path song has to follow (plan: "Renames"). With the folder library only (its caller, folderLibrary.js, checks the flag), to the
// library's own store only. A move is delete-old plus add-new: the old song path gets a tombstone, setlist entries and THIS device's recents entries are rewritten, kept files
// and an artist's pin follow a folder rename. Other devices' recents files are never edited (they heal by score hash, or the entry drops out when it is not found). Each
// step is tried on its own; a step that fails is returned as a warning and never undoes the move (the files have moved and are verified).
import { listRecords, saveSetlist, readRecord, updateRecord, newRecents, deviceFileStem, readPins, pin as pinRecord, unpin as unpinRecord, readIgnored, keepFile, unkeepFile } from './storage/libraryRecords.js';
import { recordDeletion, recordRestore } from './storage/libraryTombstones.js';
import { rewriteEntries, rewritePath, isInside } from './storage/pathMove.js';
import { foldName } from './storage/layoutNames.js';

/**
 * Follows a finished move of `from` to `to`. `songs` are the song folders that were under `from` (their old paths). Returns { updated: { setlists, recents, kept, pins, tombstones }, warnings: [{ what, error }] }.
 */
export async function followMove(store, { from, to, songs = [], deviceId }) {
    const updated = { setlists: 0, recents: 0, kept: 0, pins: 0, tombstones: 0 };
    const warnings = [];
    const step = async (what, fn) => { try { await fn(); } catch (err) { warnings.push({ what, error: err?.message || String(err) }); } };

    await step('setlists', async () => {
        for (const r of (await listRecords(store, 'setlist')).records) {
            if (!r.doc.entries.some((e) => isInside(e.path, from))) continue;
            await saveSetlist(store, r.doc.id, (d) => { if (rewriteEntries(d, from, to)) updated.setlists++; return d; });
        }
    });
    await step('recents', async () => {
        if (!deviceId) return;
        const stem = deviceFileStem(deviceId);
        const have = await readRecord(store, 'recents', stem);
        if (!have?.doc || have.readOnly || !have.doc.entries.some((e) => isInside(e.path, from))) return;
        await updateRecord(store, 'recents', stem, () => newRecents(deviceId, Date.now()), (d) => { if (d.device === deviceId && rewriteEntries(d, from, to)) updated.recents++; return d; });
    });
    await step('kept files', async () => {
        for (const i of (await readIgnored(store)).items) {
            const next = rewritePath(i.path, from, to);
            if (next === null || foldName(next) === foldName(i.path)) continue;   // not under the folder, or a case-only rename (same record)
            await keepFile(store, next, i.size);
            await unkeepFile(store, i.path);
            updated.kept++;
        }
    });
    if (!from.includes('/')) {   // an artist folder: the artist's pin is keyed by name
        await step('pin', async () => {
            const name = (await readPins(store)).artists.find((a) => foldName(a) === foldName(from));
            if (!name || foldName(name) === foldName(to)) return;   // a case-only rename keeps the same pin file
            await pinRecord(store, { kind: 'artist', name: to });
            await unpinRecord(store, { kind: 'artist', name });
            updated.pins++;
        });
    }
    await step('tombstones', async () => {
        // The new place, and the folders above it, may have been deleted or moved away from before: their records must not hide what is there now
        const taken = new Set();
        for (const path of [to, ...songs.map((p) => rewritePath(p, from, to))]) {
            const parts = String(path).split('/');
            for (let n = 1; n <= parts.length; n++) taken.add(parts.slice(0, n).join('/'));
        }
        for (const p of taken) await recordRestore(store, p);
        for (const p of songs) {
            if (foldName(rewritePath(p, from, to)) === foldName(p)) continue;   // a case-only rename: the old and new path are the same identity, a tombstone would hide the song
            await recordDeletion(store, p); updated.tombstones++;
        }
    });
    return { updated, warnings };
}
