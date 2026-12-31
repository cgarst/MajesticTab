// rigLibrary.js
// The person's rigs in the folder library: one `.mrig` file each, `_library/rigs/<rig id>.mrig`, with its captures, so
// they are carried between devices and backed up with the songs. The files are the list; the device keeps a working
// copy, and `known` (what each file held when this device last saw it) says which side changed. Pure: the store and the
// way to and from a file are passed in.

export const RIG_DIR = '_library/rigs/';

export const rigPath = (id) => `${RIG_DIR}${id}.mrig`;
/** A rig as one value that changes with anything the file holds. */
export const rigPrint = (rig) => JSON.stringify([rig.name, rig.presets]);

const versionOf = (st) => String(st.version ?? `${st.size}:${st.modifiedTime}`);

/**
 * Brings the library's rig files and this device's rigs into step. A file that changed since it was last seen wins;
 * otherwise what was saved, added or deleted here goes to the library.
 * @param local  the rigs as saved on this device: [{ id, name, presets }]
 * @param known  { id: { version, print } } from the last run
 * @param io     toBytes(rig), fromBytes(bytes) -> { name, presets } | null, isFactory(rig): the untouched starting rig,
 *               isSample(rig): an untouched sample rig, which stays on the device and is not written
 * Resolves { changed: [rig to add or replace], removed: [id], known }.
 */
export async function syncRigs(store, local, known, { toBytes, fromBytes, isFactory, isSample = () => false }) {
    const changed = [], removed = [], seen = {};
    const files = new Map();
    for (const { path } of await store.list(RIG_DIR)) {
        const id = path.slice(RIG_DIR.length).replace(/\.mrig$/, '');
        const st = path.endsWith('.mrig') && !id.includes('/') && await store.stat(path);
        if (st) files.set(id, versionOf(st));
    }
    const mine = new Map(local.map((r) => [r.id, r]));

    const write = async (rig, ifVersion) => {
        try {
            await store.write(rigPath(rig.id), await toBytes(rig), ifVersion === undefined ? {} : { ifVersion });
            const st = await store.stat(rigPath(rig.id));
            seen[rig.id] = { version: versionOf(st), print: rigPrint(rig) };
        } catch (error) {
            // A capture that is gone, or a file changed meanwhile: the next run tries again
            console.warn(`[rig] ${rig.name} was not written to the library:`, error);
            if (known[rig.id]) seen[rig.id] = known[rig.id];
        }
    };

    for (const [id, version] of files) {
        const rig = mine.get(id), was = known[id];
        if (was?.version === version) {
            if (!rig) { await store.delete(rigPath(id)); continue; } // deleted here
            if (rigPrint(rig) === was.print) seen[id] = was;
            else await write(rig, (await store.stat(rigPath(id))).version);
            continue;
        }
        let read = null;
        try { read = await fromBytes(await store.read(rigPath(id))); } catch (error) { console.warn(`[rig] ${rigPath(id)} could not be read:`, error); }
        // A file this app cannot read is left as it is, and so is this device's copy
        if (!read) { if (was) seen[id] = was; continue; }
        const next = { id, name: read.name, presets: read.presets };
        changed.push(next);
        seen[id] = { version, print: rigPrint(next) };
    }

    for (const rig of local) {
        if (files.has(rig.id)) continue;
        // Gone from the library since it was last seen: deleted on another device
        if (known[rig.id]) removed.push(rig.id);
        else if (isSample(rig)) continue;
        else if (!isFactory(rig)) await write(rig);
        // The untouched starting rig is not worth a copy from every device, nor a place beside the library's own
        else if (files.size) removed.push(rig.id);
    }
    return { changed, removed, known: seen };
}
