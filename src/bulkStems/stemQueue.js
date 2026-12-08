// stemQueue.js
// What "Bulk stem generation" can split, and its run: one song after another, because the separator takes one at a time.
// No DOM and no imports; the split itself is passed in. Unit tested in tests/bulkStems.test.mjs.

/**
 * The recording of a library song (its merged view) to split: a full band audio file of a song that has no stems yet.
 * The one chosen for Full band, else the first. Null when there is nothing to split.
 */
export function unsplitRecording(view) {
    const recordings = view?.recordings || [];
    if (recordings.some((r) => r.stemGroup || r.stems?.length || r.role === 'stem')) return null;
    const gone = new Set((view?.missing || []).map((m) => m.recording));
    const able = recordings.filter((r) => r.role === 'original' && !gone.has(r.id) && r.sources.some((s) => s.type === 'file' && s.path));
    return able.find((r) => r.id === view.selected?.original) || able[0] || null;
}

/**
 * @param {object} options
 * @param {(song: object, io: { signal: AbortSignal, onProgress: (phase: string, percent: number, overall: number) => void }) => Promise<void>} options.splitOne
 * @param {() => void} [options.onChange]
 */
export function createStemRun({ splitOne, onChange = () => {} }) {
    const items = new Map(); // song id -> { state: 'queued'|'splitting'|'done'|'failed', phase, overall, message }
    const queue = [];
    let controller = null;
    let finished = null; // the promise of the run that is going

    async function work() {
        while (queue.length) {
            const song = queue.shift();
            const item = items.get(song.id);
            controller = new AbortController();
            Object.assign(item, { state: 'splitting', phase: 'read', overall: 0 });
            run.current = song.id;
            onChange();
            try {
                await splitOne(song, {
                    signal: controller.signal,
                    onProgress: (phase, _percent, overall) => { Object.assign(item, { phase, overall }); onChange(); },
                });
                item.state = 'done';
            } catch (e) {
                if (controller.signal.aborted) items.delete(song.id);
                else {
                    Object.assign(item, { state: 'failed', message: e?.message || 'The song could not be split' });
                    // Without the model no other song can be split either
                    if (item.phase === 'model') { run.error = item.message; stop(); }
                }
            }
            onChange();
        }
    }

    /** Ends the run: the song being split is dropped (nothing half-made is kept) and the waiting ones leave the queue. */
    function stop() {
        for (const song of queue.splice(0)) items.delete(song.id);
        if (run.running && !run.error) controller?.abort();
        onChange();
    }

    /** Adds songs to the queue and starts it if it is not going. Resolves when the queue is empty. */
    function add(songs) {
        for (const song of songs) {
            if (['queued', 'splitting', 'done'].includes(items.get(song.id)?.state)) continue;
            items.set(song.id, { state: 'queued', phase: '', overall: 0, message: '' });
            queue.push(song);
            run.total++;
        }
        if (!run.running && queue.length) {
            run.running = true;
            run.error = '';
            finished = work().finally(() => { run.running = false; run.current = null; onChange(); });
        }
        onChange();
        return finished || Promise.resolve();
    }

    const count = (state) => [...items.values()].filter((i) => i.state === state).length;
    const run = { items, add, stop, count, running: false, current: null, total: 0, error: '' };
    return run;
}
