// remoteSplit.js
// Bulk separation over web access: the computer splits (bulkStemsTool.js there), and this is its run as a browser sees it,
// with the shape of stemQueue.js's run. No DOM and no imports. Unit tested in tests/bulkStems.test.mjs.

/**
 * @param {object} options
 * @param {{ splitState: () => Promise<object|null>, splitRun: (ask: object) => Promise<void> }} options.remote
 * @param {(songs: object[]) => Promise<object[]|null>} [options.jobs] what a server container needs to be told of each
 *   song; null when it is the computer, which reads its own library
 * @param {() => void} [options.onChange]
 */
export function createRemoteRun({ remote, jobs = async () => null, onChange = () => {} }) {
    const run = {
        items: new Map(),
        running: false, current: null, total: 0, error: '',
        count: (state) => [...run.items.values()].filter((i) => i.state === state).length,
        queuePosition: (id) => run.items.get(id)?.position ?? -1,
        /** Takes what the computer says now. */
        async sync() {
            const said = (await remote.splitState())?.run;
            run.items = new Map(said?.items ?? []);
            Object.assign(run, { running: Boolean(said?.running), current: said?.current ?? null, total: said?.total ?? 0, error: said?.error ?? '' });
            onChange();
        },
        async add(songs) {
            try {
                await remote.splitRun({ songs: await jobs(songs) || songs.map(({ id, embeddedTab }) => ({ id, embeddedTab })) });
            } catch (e) {
                run.error = e?.message || 'The computer did not answer';
                onChange();
            }
        },
        stop: () => remote.splitRun({ stop: true }).catch(() => {}),
    };
    return run;
}
