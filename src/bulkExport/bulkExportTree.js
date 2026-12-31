// bulkExport/bulkExportTree.js
// The work behind Tools → Export files: the folder library's songs, all or one artist's, each as its own .mpak. No DOM here, so it runs under
// node; bulkExportTool.js draws the page and saves what this returns. The library is only read.
// Words follow agents/ui-copy.md; "mapping" is used for audio or video to score. The warning sentences are the proposed wording in folderLibraryText.js.
import { exportWarningSentences } from '../folderLibraryText.js';
import { nativePlaceOf } from '../libraryReadNative.js';
import { extractPlayedBarsFromFile } from '../urlImport/attachSync.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const aborted = () => Object.assign(new Error('Export cancelled'), { name: 'AbortError' });

/** The songs an export covers: every song (books are not songs), or one artist's when `artist` is given. */
export function exportSongs(lib, artist = '') {
    const songs = lib?.enabled ? lib.listSongs().filter((s) => s.kind !== 'book') : [];
    return artist ? songs.filter((s) => s.artist === artist) : songs;
}

/** The artists that can be chosen, in name order, with how many songs each has. */
export function exportArtists(lib) {
    const counts = new Map();
    for (const s of exportSongs(lib)) if (s.artist) counts.set(s.artist, (counts.get(s.artist) || 0) + 1);
    return [...counts].map(([name, songs]) => ({ name, songs })).sort((a, b) => a.name.localeCompare(b.name));
}

/** `name`, or `name (2)` and so on, so that two songs never get the same file name. */
function uniqueName(name, used) {
    const stem = name.replace(/\.mpak$/, '');
    let out = name;
    for (let n = 2; used.has(out.toLowerCase()); n++) out = `${stem} (${n}).mpak`;
    used.add(out.toLowerCase());
    return out;
}

// A sync map that is, or may be (a stub: its points are still in the pack), a list of bar times
const mayHoldBarTimes = (view) => (view.recordings || []).some((r) => (r.syncs || []).some(({ data }) => data?.anchorType === 'bar' && (data.stub === 1 || typeof data.points?.[0] === 'number')));

/** The bars played by the scores that lists of bar times are for, by score sha256. Only alphaTab knows them; the native side places the times. */
async function playedBarsOf(core, place, views, readPlayedBars) {
    const out = {};
    const candidates = views.filter(mayHoldBarTimes);
    if (!candidates.length) return out;
    for (const { sha256, data } of await core.invoke('bulk_export_bar_scores', { place, views: candidates })) {
        out[sha256] = await readPlayedBars(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
    }
    return out;
}

/**
 * Exports one .mpak per song. Resolves { files, exported, failed: [{ path, reason }], skipped, warnings }, { empty: true } when there was nothing to
 * export, or { cancelled: true, exported }. In the app the native side writes the packs, into `dir` when one is given and else into the app's cache, and
 * `files` holds their paths. Otherwise `files` holds { name, blob }. `lib` is the folder library, `signal` an AbortSignal.
 */
export async function runPackExport({ lib, artist = '', dir = null, signal, onProgress = () => {}, readPlayedBars = extractPlayedBarsFromFile }) {
    const views = exportSongs(lib, artist);
    if (!views.length) return { empty: true, failed: [] };
    const core = globalThis.window?.__TAURI__?.core;
    const place = typeof lib.place === 'function' ? nativePlaceOf(lib.place()) : null;
    if (core?.invoke && core?.Channel && place) {
        if (signal?.aborted) return { cancelled: true, exported: 0 };
        const channel = new core.Channel();
        channel.onmessage = (m) => {
            if (m?.type === 'progress') onProgress({ phase: 'export', current: m.current, total: m.total, name: m.name || '' });
        };
        const onAbort = () => { core.invoke('bulk_export_cancel').catch(() => {}); };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const playedBars = await playedBarsOf(core, place, views, readPlayedBars);
            if (signal?.aborted) return { cancelled: true, exported: 0 };
            const res = await core.invoke('bulk_export_packs', { place, views, playedBars, dir, nowMs: Date.now(), onEvent: channel });
            if (res?.status === 'cancelled') return { cancelled: true, exported: res.exported ?? 0 };
            if (res?.status === 'empty') return { empty: true, failed: res.failed || [] };
            return { files: res.files || [], exported: res.exported ?? 0, failed: res.failed || [], skipped: res.skipped || [], warnings: res.warnings || [] };
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
    }

    const files = [];
    const used = new Set();
    let out;
    try {
        out = await lib.exportAll({
            views,
            onProgress: (p) => { if (signal?.aborted) throw aborted(); onProgress(p); },
            sink: async ({ filename, blob }) => { files.push({ name: uniqueName(filename, used), blob }); },
        });
    } catch (err) {
        if (err?.name === 'AbortError') return { cancelled: true, exported: 0 };
        throw err;
    }
    if (signal?.aborted) return { cancelled: true, exported: 0 };
    if (!out || (!files.length && !out.failed.length)) return { empty: true, failed: [] };
    return { files, exported: out.exported, failed: out.failed, skipped: out.skipped, warnings: out.warnings };
}

/** The status line after a run. `inFolder` says the packs went straight into a chosen folder, so those made before a cancel are still there. */
export function packExportStatus(result, { inFolder = false } = {}) {
    if (result.cancelled) return inFolder && result.exported ? `Export cancelled. ${plural(result.exported, 'song pack')} saved` : 'Export cancelled';
    if (result.empty) return 'No songs to export';
    const failed = result.failed.length ? `, ${result.failed.length} could not be exported` : '';
    return `Exported ${plural(result.exported, 'song')}${failed}`;
}

/** Lines to list under the status: what failed (path and reason) and the warning sentences. Empty when all went well. */
export function packExportDetails(result) {
    if (!result || result.cancelled) return [];
    return [
        ...(result.failed || []).slice(0, 20).map((f) => `${f.path}: ${f.reason}`),
        ...((result.failed?.length || 0) > 20 ? [`${result.failed.length - 20} more could not be exported`] : []),
        ...exportWarningSentences(result.warnings || []),
    ];
}
