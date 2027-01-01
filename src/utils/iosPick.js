// The iPhone and iPad app: files are chosen in the system's document picker (the ios-folder plugin's `choose`). A WebView file input
// there first asks between Photo Library, Take Photo and Choose File. Picture inputs stay plain inputs.

import { isIOSDevice } from './iosAudioUnlock.js';
import { showToast } from './toast.js';

const tauri = () => (typeof window === 'undefined' ? null : window.__TAURI__);
export const hasIosPicker = () => Boolean(isIOSDevice() && tauri()?.core?.invoke && tauri()?.path?.appCacheDir && tauri()?.fs?.readFile);

// A file made from bytes has no type unless given one, and playback reads it
const TYPES = {
    mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
    flac: 'audio/flac', webm: 'audio/webm', mid: 'audio/midi', midi: 'audio/midi', zip: 'application/zip', pdf: 'application/pdf',
    txt: 'text/plain', json: 'application/json',
};
const extOf = (name) => String(name).split('.').pop().toLowerCase();

// The picker greys out what a filter does not name, and iOS has no type for Guitar Pro, SoundFont, backup or model
// files. A filter is given only when it knows every extension asked for.
function extensionsFor(accept) {
    const extensions = String(accept || '').split(',').map((t) => t.trim()).filter((t) => t.startsWith('.')).map((t) => t.slice(1).toLowerCase());
    return extensions.every((e) => TYPES[e]) ? extensions : [];
}

let clearedOldCopies = false;

/** Resolves to [{ path, name }] for the app's own copies of the chosen files; empty when cancelled. */
export async function pickDocuments({ multiple = false, accept = '' } = {}) {
    const { core, path, fs } = tauri();
    const dir = await path.join(await path.appCacheDir(), 'pick');
    // Copies from earlier runs. Not at every pick: an import may still be reading the last one's
    if (!clearedOldCopies) {
        clearedOldCopies = true;
        await fs.remove(dir, { recursive: true }).catch(() => {});
    }
    const chosen = await core.invoke('plugin:ios-folder|choose', { dir, multiple, extensions: extensionsFor(accept) });
    return chosen?.files || [];
}

/** The whole file as a File. */
export async function readDocument({ path, name }) {
    const { fs } = tauri();
    const [bytes, info] = await Promise.all([fs.readFile(path), fs.stat(path)]);
    return new File([bytes], name, { type: TYPES[extOf(name)] || '', lastModified: info.mtime ? new Date(info.mtime).getTime() : Date.now() });
}

// For files too large to hold in memory (a backup, a separation model, a song pack): read by range. It has name, size,
// slice(start, end).arrayBuffer() and, for a reader that does want all of it, arrayBuffer().
export async function rangedDocument({ path, name }) {
    const { fs } = tauri();
    const { size } = await fs.stat(path);
    const read = async (start, end) => {
        const out = new Uint8Array(Math.max(0, end - start));
        const handle = await fs.open(path, { read: true });
        try {
            await handle.seek(start, fs.SeekMode.Start);
            let at = 0;
            while (at < out.length) {
                const n = await handle.read(out.subarray(at));
                if (!n) break;
                at += n;
            }
            return out.buffer.slice(0, at);
        } finally {
            await handle.close();
        }
    };
    return { name, size, arrayBuffer: () => read(0, size), slice: (start = 0, end = size) => ({ arrayBuffer: () => read(start, Math.min(end, size)) }) };
}

/** A chosen file for its reader: a song pack is read in pieces, anything else whole. */
export const openDocument = (doc) => (/\.mpak$/i.test(doc.name) ? rangedDocument(doc) : readDocument(doc));

/**
 * Stands in for input.click() on a file input. In the iPhone and iPad app the document picker opens instead, and the
 * input gets the same files and change or cancel event.
 * @param {HTMLInputElement} input
 * @param {{ranged?: boolean}} [options]  ranged: the files are read in pieces by their reader (see rangedDocument)
 */
export async function openFileInput(input, { ranged = false } = {}) {
    if (!hasIosPicker()) { input.click(); return; }
    let files = [];
    try {
        const picked = await pickDocuments({ multiple: input.multiple, accept: input.accept });
        for (const doc of picked) {
            const file = await (ranged ? rangedDocument(doc) : openDocument(doc));
            files.push(file);
            // The picker's copy has been read into memory
            if (file instanceof File) await tauri().fs.remove(doc.path).catch(() => {});
        }
    } catch (err) {
        console.warn('Could not read the chosen file:', err);
        showToast('Could not read that file', 'error');
        files = [];
    }
    if (files.length) Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event(files.length ? 'change' : 'cancel', { bubbles: true }));
}
