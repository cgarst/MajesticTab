// The iPhone and iPad app: files are chosen in the system's document picker (tauri-plugin-dialog). A WebView file input
// there first asks between Photo Library, Take Photo and Choose File. Picture inputs stay plain inputs.

import { isIOSDevice } from './iosAudioUnlock.js';
import { showToast } from './toast.js';

const tauri = () => (typeof window === 'undefined' ? null : window.__TAURI__);
export const hasIosPicker = () => Boolean(isIOSDevice() && tauri()?.dialog?.open && tauri()?.fs?.readFile);

// A file made from bytes has no type unless given one, and playback reads it
const TYPES = {
    mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
    flac: 'audio/flac', webm: 'audio/webm', mid: 'audio/midi', midi: 'audio/midi', zip: 'application/zip', pdf: 'application/pdf',
    txt: 'text/plain', json: 'application/json',
};
const extOf = (name) => String(name).split('.').pop().toLowerCase();

// The picker greys out what a filter does not name, and iOS has no type for Guitar Pro, SoundFont, backup or model
// files. A filter is given only when it knows every extension asked for.
function filtersFor(accept) {
    const extensions = String(accept || '').split(',').map((t) => t.trim()).filter((t) => t.startsWith('.')).map((t) => t.slice(1).toLowerCase());
    return extensions.length && extensions.every((e) => TYPES[e]) ? [{ name: 'Files', extensions }] : [];
}

function nameOf(path) {
    const last = String(path).split('/').pop() || 'file';
    try { return decodeURIComponent(last); } catch { return last; }
}

/** Resolves to [{ path, name }] for the app's own copies of the chosen files; empty when cancelled. */
export async function pickDocuments({ multiple = false, accept = '' } = {}) {
    const picked = await tauri().dialog.open({ multiple, pickerMode: 'document', filters: filtersFor(accept) });
    return [picked].flat().filter(Boolean).map((path) => ({ path, name: nameOf(path) }));
}

/** The whole file as a File. */
export async function readDocument({ path, name }) {
    const { fs } = tauri();
    const [bytes, info] = await Promise.all([fs.readFile(path), fs.stat(path)]);
    return new File([bytes], name, { type: TYPES[extOf(name)] || '', lastModified: info.mtime ? new Date(info.mtime).getTime() : Date.now() });
}

// For files too large to hold in memory (a backup, a separation model): read by range. It has only name, size and
// slice(start, end).arrayBuffer(), which is all their readers use.
async function rangedDocument({ path, name }) {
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
    return { name, size, slice: (start = 0, end = size) => ({ arrayBuffer: () => read(start, Math.min(end, size)) }) };
}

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
            files.push(await (ranged ? rangedDocument(doc) : readDocument(doc)));
            // The picker's copy has been read into memory
            if (!ranged) await tauri().fs.remove(doc.path).catch(() => {});
        }
    } catch (err) {
        console.warn('Could not read the chosen file:', err);
        showToast('Could not read that file', 'error');
        files = [];
    }
    if (files.length) Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event(files.length ? 'change' : 'cancel', { bubbles: true }));
}
