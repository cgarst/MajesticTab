// bulkExport/bulkExportTree.js
// Bulk export of the folder library (wiring step 6 UI): the Tools page shows these two modes instead of the old ones. No DOM here, so it runs under
// node; bulkExportTool.js draws the page and calls runTreeExport. The library is only read.
//   packs  one .mpak per song, bundled into one ZIP (folderLibrary.exportAll)
//   files  the library folders as they are: every song's files at the same paths, in one ZIP (setlists, pins and recents are not files of a song and are not included)
// Words follow agents/ui-copy.md; "mapping" is used for audio or video to score. The warning sentences are the proposed wording in folderLibraryText.js.
import { packsToBlob } from '../storage/folderExport.js';
import { exportWarningSentences } from '../folderLibraryText.js';
import { nativePlaceOf } from '../libraryReadNative.js';

export const TREE_MODES = Object.freeze([
    { id: 'packs', label: 'Song packs' },
    { id: 'files', label: 'Library folders' },
]);
export const TREE_MODE_TEXT = Object.freeze({
    packs: 'Export every song in your library as a .mpak file, bundled into one ZIP. Each pack holds the score, its audio and its mappings, and opens in any Music Pack app.',
    files: 'Export your library folders as they are: every song’s files at the same paths, bundled into one ZIP. Setlists, pins and recents are not included.',
});
export const TREE_ACTION_LABEL = Object.freeze({ packs: 'Export song packs as ZIP', files: 'Export library folders as ZIP' });

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const aborted = () => Object.assign(new Error('Export cancelled'), { name: 'AbortError' });

/**
 * Runs one bulk export. Resolves { blob, filename, exported, failed: [{ path, reason }], skipped: [{ path, reason }], warnings } or { empty: true } when there was nothing to export,
 * or { cancelled: true }. `lib` is the folder library (exportAll), `onProgress({ phase, current, total, name })`, `signal` an AbortSignal.
 */
export async function runTreeExport({ lib, mode, signal, onProgress = () => {}, today = new Date().toISOString().slice(0, 10) }) {
    if (!lib?.enabled) return { empty: true };
    const filename = mode === 'files' ? `MajesticTab_Library_Folders_${today}.zip` : `MajesticTab_Song_Packs_${today}.zip`;
    const core = globalThis.window?.__TAURI__?.core;
    const place = typeof lib.place === 'function' ? nativePlaceOf(lib.place()) : null;
    if (core?.invoke && core?.Channel && place) {
        if (signal?.aborted) return { cancelled: true };
        const channel = new core.Channel();
        channel.onmessage = (m) => {
            if (m?.type === 'progress') onProgress({ phase: 'export', current: m.current, total: m.total, name: m.name || '' });
        };
        const onAbort = () => { core.invoke('bulk_export_cancel').catch(() => {}); };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const views = mode === 'files' ? null : (typeof lib.listSongs === 'function' ? lib.listSongs() : []);
            const res = await core.invoke('bulk_export_zip', { place, mode, filename, views, nowMs: Date.now(), onEvent: channel });
            if (res?.status === 'cancelled') return { cancelled: true };
            if (res?.status === 'empty') return { empty: true, failed: res.failed || [], skipped: res.skipped || [] };
            return {
                zipPath: res.zipPath,
                filename,
                exported: res.exported ?? 0,
                failed: res.failed || [],
                skipped: res.skipped || [],
                warnings: res.warnings || [],
            };
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
    }

    const entries = [];
    const progress = (p) => { if (signal?.aborted) throw aborted(); onProgress(p); };
    let out;
    try {
        out = mode === 'files'
            ? await lib.exportAll({ mode: 'files', onProgress: progress, sink: async ({ name, data }) => { entries.push({ name, data }); } })
            : await lib.exportAll({ onProgress: progress, sink: async ({ name, blob }) => { entries.push({ name, data: blob }); } });
    } catch (err) {
        if (err?.name === 'AbortError') return { cancelled: true };
        throw err;
    }
    if (!out || !entries.length) return { empty: true, failed: out?.failed || [], skipped: out?.skipped || [] };
    if (signal?.aborted) return { cancelled: true };
    const blob = await packsToBlob(entries);
    return {
        blob, filename,
        exported: out.exported ?? entries.length, failed: out.failed || [], skipped: out.skipped || [], warnings: out.warnings || [],
    };
}

/** The status line after a run. */
export function treeExportStatus(result, mode) {
    if (result.cancelled) return 'Export cancelled';
    if (result.empty) return mode === 'files' ? 'No library files found' : 'No songs to export';
    const what = mode === 'files' ? plural(result.exported, 'file') : plural(result.exported, 'song');
    const failed = result.failed.length ? `, ${result.failed.length} could not be exported` : '';
    return `Exported ${what}${failed}`;
}

/** Lines to list under the status: what failed (path and reason) and the warning sentences. Empty when all went well. */
export function treeExportDetails(result) {
    if (!result || result.cancelled || result.empty) return [];
    return [
        ...result.failed.slice(0, 20).map((f) => `${f.path}: ${f.reason}`),
        ...(result.failed.length > 20 ? [`${result.failed.length - 20} more could not be exported`] : []),
        ...exportWarningSentences(result.warnings || []),
    ];
}
