// align.worker.js
// Runs automatic mapping (align.js) off the page's thread. One run per worker: the page ends the worker to cancel.

import { autoAlign } from './align.js';

self.onmessage = ({ data }) => {
    let last = -1;
    try {
        const result = autoAlign(data, (share) => {
            const percent = Math.floor(share * 100);
            if (percent !== last) { last = percent; self.postMessage({ progress: share }); }
        });
        self.postMessage({ result });
    } catch (e) {
        self.postMessage({ error: { code: e.code || 'failed', message: e.message, detail: e.detail } });
    }
};
