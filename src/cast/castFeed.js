// castFeed.js
// Draws the pieces of the stream the TV asks for. The app serves the playlist and tells the page (the `cast-segment` event)
// when the TV wants a piece it does not have. The page draws it and hands it over, and meanwhile keeps drawing the next few
// so the TV rarely waits. A seek on the TV is simply a request for a piece far from the last one: it is drawn first, and
// the pieces ahead of it follow. One piece is drawn at a time (they share a canvas and an encoder).

const AHEAD = 2;   // pieces drawn beyond the newest one asked for

/**
 * @param {{ count: number, init: () => Promise<Uint8Array>, segment: (n: number) => Promise<Uint8Array> }} stream
 * @param {{ put: (key: string, bytes: Uint8Array) => Promise<void>, onError: (error: Error) => void }} hooks
 * @returns {{ want: (key: string) => void, stop: () => void }}
 */
export function feedSegments(stream, { put, onError }) {
    const asked = [];          // names the TV is waiting for, the newest last
    const sent = new Set();    // names handed to the app (it may have dropped an old one; it asks again if it needs it)
    let newest = -1;
    let stopped = false;
    let current = null;        // the piece being drawn now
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
                const bytes = key === 'init' ? await stream.init() : await stream.segment(index(key));
                if (stopped) break;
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

    return { want, stop: () => { stopped = true; asked.length = 0; } };
}
