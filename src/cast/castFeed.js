// castFeed.js
// Draws the pieces of the stream the TV asks for. The app serves the playlist and tells the page (the `cast-segment` event)
// when the TV wants a piece it does not have. The page draws it and hands it over, and meanwhile keeps drawing the next few
// so the TV rarely waits. A seek on the TV is simply a request for a piece far from the last one: it is drawn first, and
// the pieces ahead of it follow. One piece is drawn at a time (they share a canvas and an encoder).

const AHEAD = 8;   // pieces drawn beyond the newest one asked for (about 50 s), so a slow moment does not stop the TV

/**
 * @param {{ count: number, init: () => Promise<Uint8Array>, segment: (n: number) => Promise<Uint8Array> }} stream
 * @param {{ put: (key: string, bytes: Uint8Array) => Promise<void>, onError: (error: Error) => void, onDrawn?: (ms: number) => void }} hooks
 *   onDrawn: how long a piece took to draw
 * @returns {{ want: (key: string) => void, reset: () => void, stop: () => void }}
 */
export function feedSegments(stream, { put, onError, onDrawn = () => {} }) {
    const asked = [];          // names the TV is waiting for, the newest last
    const sent = new Set();    // names handed to the app (it may have dropped an old one; it asks again if it needs it)
    let newest = null;         // the highest piece asked for; nothing is drawn ahead until the TV has asked for one
    let stopped = false;
    let current = null;        // the piece being drawn now
    let epoch = 0;             // changes when the sound does: a piece drawn for the old one is thrown away
    let running = false;

    const index = (key) => (key === 'init' ? -1 : Number(key.slice(3)));

    function want(key) {
        if (stopped || key === current) return;
        sent.delete(key);
        const at = asked.indexOf(key);
        if (at >= 0) asked.splice(at, 1);
        asked.push(key);
        const n = index(key);
        if (n >= 0) newest = n;
        run();
    }

    const next = () => {
        if (asked.length) return asked.pop();
        if (newest === null) return null;
        for (let n = newest + 1; n <= Math.min(stream.count - 1, newest + AHEAD); n++) {
            if (!sent.has(`seg${n}`)) return `seg${n}`;
        }
        return null;
    };

    async function run() {
        if (running) return;
        running = true;
        try {
            while (!stopped) {
                const key = next();
                if (!key) break;
                current = key;
                const mine = epoch;
                const started = Date.now();
                const bytes = key === 'init' ? await stream.init() : await stream.segment(index(key));
                if (key !== 'init') onDrawn(Date.now() - started);
                if (stopped) break;
                if (mine !== epoch) { current = null; continue; }
                await put(key, bytes);
                sent.add(key);
                current = null;
            }
        } catch (error) {
            if (!stopped && error?.name !== 'AbortError') onError(error instanceof Error ? error : new Error(String(error)));
        } finally {
            running = false;
            current = null;
        }
    }

    /** The sound changed: what was asked for and sent is out of date. */
    function reset() {
        epoch++;
        asked.length = 0;
        sent.clear();
        newest = null;
    }

    return { want, reset, stop: () => { stopped = true; asked.length = 0; } };
}
