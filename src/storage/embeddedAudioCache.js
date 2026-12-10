// embeddedAudioCache.js
// Device-local cache of which .gp tabs (by sha256) contain embedded audio, so each file is inspected at most once.

import { scoreBytesOnDevice } from '../folderLibraryPath.js';
import { hasAudioAsset } from '../bulkStems/stemQueue.js';

export const EMBEDDED_AUDIO_CACHE_KEY = 'majestictab_embedded_audio';

/** Reads `{ [sha256]: 1 | 0 }` from localStorage (empty object when unavailable). */
export function readEmbeddedAudioCache() {
    try {
        return JSON.parse(globalThis.localStorage?.getItem(EMBEDDED_AUDIO_CACHE_KEY)) || {};
    } catch {
        return {};
    }
}

let checking = Promise.resolve(false);

/**
 * Inspects `.gp` tabs not yet in `majestictab_embedded_audio` (by reading their ZIP entries on this device)
 * and records `1` or `0` per sha256. Resolves to `true` if at least one newly checked tab has embedded audio.
 */
export function checkEmbeddedTabs(unchecked, { lib } = {}) {
    if (!unchecked?.length || !globalThis.fflate?.unzipSync) return Promise.resolve(false);
    const next = checking.then(async () => {
        const checked = readEmbeddedAudioCache();
        const todo = unchecked.filter(({ tab }) => tab && !(tab in checked));
        if (!todo.length) return false;
        const save = () => {
            try { globalThis.localStorage?.setItem(EMBEDDED_AUDIO_CACHE_KEY, JSON.stringify(checked)); } catch { /* read again next time */ }
        };
        let read = 0;
        let foundAny = false;
        for (const { path, tab } of todo) {
            if (tab in checked) continue;
            try {
                const bytes = await scoreBytesOnDevice(path, tab, lib);
                if (!bytes) continue;
                const has = hasAudioAsset(bytes, globalThis.fflate.unzipSync);
                checked[tab] = has ? 1 : 0;
                if (has) foundAny = true;
                if (++read % 20 === 0) save();
            } catch (e) {
                console.warn('[Embedded audio] could not check a tab:', e);
            }
        }
        save();
        return foundAny;
    });
    checking = next.catch(() => false);
    return next;
}
