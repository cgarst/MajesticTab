// iosBackgroundTask.js
// Thin wrapper around the shared mobile background task helper (backgroundTask.js) for iOS library reads.
import { startBackgroundTask } from './backgroundTask.js';

/**
 * @param {object} [options]
 * @param {string} [options.detail] - what is shown under the title
 * @param {string} [options.kind]
 * @param {string} [options.title]
 * @returns {{ update: (opts: { percent?: number }) => void, end: (outcome?: 'done'|'error'|'cancelled', message?: string) => void }}
 */
export function startIosBackgroundTask({ kind = 'library', title = 'Indexing your library', detail = '' } = {}) {
    return startBackgroundTask({ kind, title, detail });
}
