// mapQueue.js
// What automatic bulk mapping (mapRunner.js) can map, and its run: one tab after another, so audio decoding and alignment stay bounded.
// No DOM; unit tested in tests/bulkMap.test.mjs.

import { syncFor } from '../storage/songFolderMerge.js';

// A score's format is its file extension, so every Guitar Pro version counts, not only `.gp`
const GP_FORMATS = new Set(['gp', 'gp3', 'gp4', 'gp5', 'gpx']);
export const isGpScore = (s) => GP_FORMATS.has(s.format) && Boolean(s.sha256);

const hasFileSource = (r) => (r?.sources || []).some((s) => s.type === 'file' && s.path);

/**
 * The local full band recording of a library song (its merged view) to map against, or null when the song has none on
 * this device: the chosen Full band recording if local, else a stem set, else the first local `original` recording.
 */
export function fullBandRecording(view) {
    if (!view || view.kind === 'book') return null;
    const recordings = view.recordings || [];
    const gone = new Set((view.missing || []).map((m) => m.recording));
    const isLocalMix = (r) => !gone.has(r.id) && !r.stems && hasFileSource(r);
    const isStemGroup = (r) => Boolean(r.stemGroup) && (r.sources || []).some((s) => s.type === 'file' && s.path
        && !(view.missing || []).some((m) => m.recording === r.id && m.path === s.path));

    const picked = view.selected?.original && recordings.find((r) => r.id === view.selected.original);
    if (picked && (isLocalMix(picked) || isStemGroup(picked) || picked.id === view.stemDefault?.lead)) {
        if (!gone.has(picked.id) && hasFileSource(picked)) return picked;
    }
    if (view.stemDefault?.lead) {
        const lead = recordings.find((r) => r.id === view.stemDefault.lead && !gone.has(r.id) && hasFileSource(r));
        if (lead) return lead;
    }
    const group = recordings.find(isStemGroup);
    if (group) return group;
    return recordings.find((r) => (r.role === 'original' || r.id === 'original') && isLocalMix(r)) || null;
}

/**
 * Guitar Pro tabs of a song (its merged view) that have full band audio and no mapping yet (neither their own,
 * borrowed from the default tab, nor sync data for embedded audio inside the `.gp` file). Returns `{ rec, tabs }`
 * with the default tab first.
 */
export function unmappedTabsForSong(view, embeddedSync = null) {
    const rec = fullBandRecording(view);
    if (!rec) return { rec: null, tabs: [] };
    const tabs = (view.scores || [])
        .filter((s) => isGpScore(s) && !syncFor(view, rec.id, s.sha256) && embeddedSync?.[s.sha256] !== 1)
        .sort((a, b) => (b.sha256 === view.defaultTab) - (a.sha256 === view.defaultTab));
    return { rec, tabs };
}

/**
 * @param {object} options
 * @param {(entry: object, io: { signal: AbortSignal, onProgress: (fraction: number) => void }) => Promise<void>} options.mapOne
 * @param {() => void} [options.onChange]
 */
export function createMapRun({ mapOne, onChange = () => {} }) {
    const items = new Map(); // entry.id -> { state: 'queued'|'mapping'|'done'|'failed', progress, message }
    const queue = [];
    let controller = null;
    let finished = null;

    async function work() {
        while (queue.length) {
            const entry = queue.shift();
            const item = items.get(entry.id);
            controller = new AbortController();
            Object.assign(item, { state: 'mapping', progress: 0 });
            run.current = entry.id;
            onChange();
            try {
                const result = await mapOne(entry, {
                    signal: controller.signal,
                    onProgress: (fraction) => { item.progress = Math.round(Math.max(0, Math.min(1, fraction || 0)) * 100); onChange(); },
                });
                Object.assign(item, { state: 'done', unchecked: Boolean(result?.unchecked) });
            } catch (e) {
                if (controller.signal.aborted) items.delete(entry.id);
                else Object.assign(item, { state: 'failed', message: e?.message || 'The tab could not be mapped.' });
            }
            onChange();
        }
    }

    /** Ends the run: the tab being mapped is dropped (nothing partial is saved) and waiting tabs leave the queue. */
    function stop() {
        for (const entry of queue.splice(0)) items.delete(entry.id);
        if (run.running) controller?.abort();
        onChange();
    }

    /** Adds tab entries to the queue and starts it if idle. Resolves when the queue is empty. */
    function add(entries) {
        for (const entry of entries) {
            if (['queued', 'mapping', 'done'].includes(items.get(entry.id)?.state)) continue;
            items.set(entry.id, { state: 'queued', progress: 0, message: '' });
            queue.push(entry);
            run.total++;
        }
        if (!run.running && queue.length) {
            run.running = true;
            finished = work().finally(() => { run.running = false; run.current = null; onChange(); });
        }
        onChange();
        return finished || Promise.resolve();
    }

    const count = (state) => [...items.values()].filter((i) => i.state === state).length;
    const queuePosition = (id) => {
        const idx = queue.findIndex((e) => e.id === id);
        return idx === -1 ? -1 : idx + 1;
    };
    const run = { items, add, stop, count, queuePosition, running: false, current: null, total: 0 };
    return run;
}
