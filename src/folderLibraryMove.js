// folderLibraryMove.js
// The references a rename or move of a path song has to follow (plan: "Renames"). With the folder library only (its caller, folderLibrary.js, checks the flag), to the
// library's own store only. Setlist entries, kept files and an artist's pin follow a folder rename, and cached recents on this device are rewritten. Each
// step is tried on its own; a step that fails is returned as a warning and never undoes the move (the files have moved and are verified).
import { listRecords, saveSetlist, readPins, pin as pinRecord, unpin as unpinRecord, readIgnored, keepFile, unkeepFile } from './storage/libraryRecords.js';
import { rewriteEntries, rewritePath, isInside } from './storage/pathMove.js';
import { foldName } from './storage/layoutNames.js';

/**
 * Follows a finished move of `from` to `to`. `songs` are the song folders that were under `from` (their old paths). Returns { updated: { setlists, recents, kept, pins }, warnings: [{ what, error }] }.
 */
export async function followMove(store, { from, to, songs = [], kv = null }) {
    const updated = { setlists: 0, recents: 0, kept: 0, pins: 0 };
    const warnings = [];
    const step = async (what, fn) => { try { await fn(); } catch (err) { warnings.push({ what, error: err?.message || String(err) }); } };

    await step('setlists', async () => {
        for (const r of (await listRecords(store, 'setlist')).records) {
            if (!r.doc.entries.some((e) => isInside(e.path, from))) continue;
            await saveSetlist(store, r.doc.id, (d) => { if (rewriteEntries(d, from, to)) updated.setlists++; return d; });
        }
    });
    await step('recents', async () => {
        if (!kv) return;
        const entries = await kv.get('recents');
        if (!Array.isArray(entries) || !entries.some((e) => isInside(e.path, from))) return;
        const doc = { entries: entries.map((e) => ({ ...e })) };
        if (rewriteEntries(doc, from, to)) {
            await kv.put('recents', doc.entries);
            updated.recents++;
        }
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
    return { updated, warnings };
}
