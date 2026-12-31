// The iPhone and iPad app's "save to a file" and "share": the file is written to the app's cache, then the Files app's export screen copies
// it where the person chooses (plugins/ios-folder, `export`), or the share sheet takes it (`share`). Saving, unlike sharing, says whether
// the file was saved.

const PIECE = 4 * 1024 * 1024;

export function hasIosSave() {
    const tauri = typeof window !== 'undefined' ? window.__TAURI__ : null;
    return Boolean(tauri?.core?.invoke && tauri.fs?.open && tauri.path?.appCacheDir);
}

/** Writes the files into a folder of the app's cache, emptied first. Resolves their paths and a function that removes the folder. */
async function writeToCache(files, name) {
    const { fs, path } = window.__TAURI__;
    const dir = await path.join(await path.appCacheDir(), name);
    const clear = () => fs.remove(dir, { recursive: true }).catch(() => {}); // not there yet, or already gone
    await clear();
    await fs.mkdir(dir, { recursive: true });
    try {
        const paths = [];
        for (const blob of [files].flat()) {
            const target = await path.join(dir, blob.name.replace(/[/\\]/g, '_'));
            const file = await fs.open(target, { write: true, create: true, truncate: true });
            try {
                // In pieces: a library backup can be too large to copy whole across the bridge
                for (let at = 0; at < blob.size; at += PIECE) {
                    let bytes = new Uint8Array(await blob.slice(at, at + PIECE).arrayBuffer());
                    while (bytes.length) bytes = bytes.subarray(await file.write(bytes));
                }
            } finally {
                await file.close();
            }
            paths.push(target);
        }
        return { paths, clear };
    } catch (err) {
        await clear();
        throw err;
    }
}

/** Saves a File, or several. Resolves 'saved', or 'cancelled' when they closed the screen. Throws when it could not be saved. */
export async function saveViaFiles(files) {
    const { paths, clear } = await writeToCache(files, 'export');
    try {
        const { state } = await window.__TAURI__.core.invoke('plugin:ios-folder|export', { paths });
        return state === 'ok' ? 'saved' : 'cancelled';
    } finally {
        await clear();
    }
}

/** Opens the share sheet for a File, or several. */
export async function shareViaSheet(files) {
    // Left in the cache until the next share: what it was shared to may still be reading it
    const { paths } = await writeToCache(files, 'share');
    await window.__TAURI__.core.invoke('plugin:ios-folder|share', { paths });
}
