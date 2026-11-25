// folderLibrarySetlists.js
// Setlists of the folder library (plan: "Decided 2026-11-24 (library source, flag on, exclusive)"). With the device-local flag ON the setlist list, picker and player read
// and write `_library/setlists` records (libraryRecords.saveSetlist, merged entry by entry on a conflict) in the flag-gated IndexedDB library store, and the old setlists
// (setlistStore.js, IndexedDB `setlists`) are neither read, written nor deleted (hidden). An entry is { id, path, sha256 }: the song's folder path and the sha256 of the
// score. The UI keeps its old shape, so this adapter presents a record as { id, name, items: [{ id, songId: path, tabId: sha256 }], createdAt, updatedAt } and every
// function here is the same call as in setlistStore.js with the library as the first argument. Nothing here runs with the flag off (setlistSource.js picks the old store).

const genId = (prefix) => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** A stored record as the old setlist shape the UI reads. */
export function recordToSetlist(rec) {
    return {
        id: rec.id, name: rec.name || '', createdAt: rec.createdAt ?? 0, updatedAt: rec.updatedAt ?? 0,
        items: (rec.entries || []).filter((e) => e && typeof e.path === 'string').map((e) => ({ id: e.id, songId: e.path, tabId: e.sha256 || null })),
    };
}

const entryOf = (songId, tabId) => ({ id: genId('sli'), path: songId, sha256: tabId || null });

export async function getAllSetlists(lib) {
    const all = (await lib.readSetlists()).map(recordToSetlist);
    return all.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export async function getSetlist(lib, id) {
    return (await getAllSetlists(lib)).find((s) => s.id === id) || null;
}

export async function createSetlist(lib, name) {
    const trimmed = String(name || '').trim() || 'Untitled setlist';
    const id = genId('setlist');
    return recordToSetlist(await lib.saveSetlist(id, (d) => { d.name = trimmed; }));
}

async function existing(lib, id) { return (await lib.readSetlists()).some((r) => r.id === id); }

export async function renameSetlist(lib, id, name) {
    const trimmed = String(name || '').trim();
    if (!trimmed || !(await existing(lib, id))) return null;
    return recordToSetlist(await lib.saveSetlist(id, (d) => { d.name = trimmed; }));
}

export const deleteSetlist = (lib, id) => lib.deleteSetlist(id);

export async function addToSetlist(lib, setlistId, songId, tabId = null) {
    if (!songId || !(await existing(lib, setlistId))) return null;
    return recordToSetlist(await lib.saveSetlist(setlistId, (d) => { d.entries.push(entryOf(songId, tabId)); }));
}

export async function addManyToSetlist(lib, setlistId, entries) {
    if (!Array.isArray(entries) || entries.length === 0 || !(await existing(lib, setlistId))) return null;
    return recordToSetlist(await lib.saveSetlist(setlistId, (d) => { for (const e of entries) if (e?.songId) d.entries.push(entryOf(e.songId, e.tabId)); }));
}

export async function removeFromSetlist(lib, setlistId, itemId) {
    if (!(await existing(lib, setlistId))) return null;
    return recordToSetlist(await lib.saveSetlist(setlistId, (d) => { d.entries = d.entries.filter((e) => e.id !== itemId); }));
}

/** Move an item by delta positions (-1 up, +1 down). */
export async function moveSetlistItem(lib, setlistId, itemId, delta) {
    if (!(await existing(lib, setlistId))) return null;
    return recordToSetlist(await lib.saveSetlist(setlistId, (d) => {
        const from = d.entries.findIndex((e) => e.id === itemId), to = from + delta;
        if (from < 0 || to < 0 || to >= d.entries.length) return;
        const [item] = d.entries.splice(from, 1);
        d.entries.splice(to, 0, item);
    }));
}
