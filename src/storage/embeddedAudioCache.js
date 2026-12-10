// embeddedAudioCache.js
// Device-local caches of which .gp tabs (by sha256) contain embedded audio, and which also carry sync data for it,
// so each file is inspected at most once.

import { hasAudioAsset } from '../bulkStems/stemQueue.js';

export const EMBEDDED_AUDIO_CACHE_KEY = 'majestictab_embedded_audio';
export const EMBEDDED_SYNC_CACHE_KEY = 'majestictab_embedded_sync';

function readCache(key) {
    try {
        return JSON.parse(globalThis.localStorage?.getItem(key)) || {};
    } catch {
        return {};
    }
}

/** Reads `{ [sha256]: 1 | 0 }` from localStorage (empty object when unavailable). */
export const readEmbeddedAudioCache = () => readCache(EMBEDDED_AUDIO_CACHE_KEY);

/** Reads `{ [sha256]: 1 | 0 }` for `.gp` tabs that carry both embedded audio and sync data. */
export const readEmbeddedSyncCache = () => readCache(EMBEDDED_SYNC_CACHE_KEY);

/** Does this `.gp` file (a ZIP) hold embedded audio AND sync points for it in `Content/score.gpif`? */
export function hasEmbeddedAudioSync(bytes, unzip) {
    if (!bytes || typeof unzip !== 'function') return false;
    let hasAudio = false;
    try {
        const entries = unzip(bytes, {
            filter: (f) => {
                if (/^Content\/Assets\/[^/]+$/.test(f.name) && !/\.(png|jpe?g|gif|bmp|svg)$/i.test(f.name)) {
                    hasAudio = true;
                    return false;
                }
                return f.name === 'Content/score.gpif';
            },
        });
        if (!hasAudio) return false;
        const gpif = entries?.['Content/score.gpif'];
        if (!gpif) return false;
        const xml = new TextDecoder().decode(gpif);
        return /<Type>\s*SyncPoint\s*<\/Type>/.test(xml);
    } catch {
        return false;
    }
}

let checking = Promise.resolve(false);

function checkTabs(unchecked, { key, inspect, lib } = {}) {
    if (!unchecked?.length || !globalThis.fflate?.unzipSync) return Promise.resolve(false);
    const next = checking.then(async () => {
        const checked = readCache(key);
        const todo = unchecked.filter(({ tab }) => tab && !(tab in checked));
        if (!todo.length) return false;
        const { scoreBytesOnDevice } = await import('../folderLibraryPath.js');
        const save = () => {
            try { globalThis.localStorage?.setItem(key, JSON.stringify(checked)); } catch { /* read again next time */ }
        };
        let read = 0;
        let foundAny = false;
        for (const { path, tab } of todo) {
            if (tab in checked) continue;
            try {
                const bytes = await scoreBytesOnDevice(path, tab, lib);
                if (!bytes) continue;
                const has = inspect(bytes, globalThis.fflate.unzipSync);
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

/**
 * Inspects `.gp` tabs not yet in `majestictab_embedded_audio` (by reading their ZIP entries on this device)
 * and records `1` or `0` per sha256. Resolves to `true` if at least one newly checked tab has embedded audio.
 */
export function checkEmbeddedTabs(unchecked, { lib } = {}) {
    return checkTabs(unchecked, { key: EMBEDDED_AUDIO_CACHE_KEY, inspect: hasAudioAsset, lib });
}

/**
 * Inspects `.gp` tabs not yet in `majestictab_embedded_sync` and records `1` or `0` per sha256 for tabs that
 * carry both embedded audio and sync points. Resolves to `true` if at least one newly checked tab has both.
 */
export function checkEmbeddedSyncTabs(unchecked, { lib } = {}) {
    return checkTabs(unchecked, { key: EMBEDDED_SYNC_CACHE_KEY, inspect: hasEmbeddedAudioSync, lib });
}
