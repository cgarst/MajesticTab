// storage/feedState.js
// Device-side state for the change feed: per storage location, the last snapshot ({ path: version }) and the one opaque feed
// token. It lives beside the sync baseline (same device, same localStorage) and is never written to the store and never
// synced; its key prefix is not in BACKUP_SETTINGS_KEYS. Losing it is harmless: detectChanges then lists the store in full.
// The storage is injectable (anything with getItem/setItem/removeItem) so the module runs in node tests.
import { detectChanges } from './changeFeed.js';

const KEY_PREFIX = 'majestictab_feed_state_';

export function createFeedStateStore(storage = globalThis.localStorage) {
    const key = (location) => KEY_PREFIX + encodeURIComponent(location);
    return {
        key,
        get(location) {
            try {
                const value = JSON.parse(storage.getItem(key(location)));
                return value && typeof value === 'object' && value.files && typeof value.files === 'object' ? value : null;
            } catch { return null; }
        },
        set(location, state) { try { storage.setItem(key(location), JSON.stringify(state)); } catch { /* quota: the next look lists in full */ } },
        clear(location) { try { storage.removeItem(key(location)); } catch { /* storage unavailable */ } },
    };
}

export const FEED_STATE_KEY_PREFIX = KEY_PREFIX;

/**
 * detectChanges for one location with its saved state read first. `commit()` saves the next state; call it only after the
 * changes were acted on. A store without a feed works unchanged (a full listing is diffed against the saved snapshot).
 */
export async function detectChangesForLocation(store, location, feedStates, opts) {
    const result = await detectChanges(store, feedStates.get(location), opts);
    return { ...result, commit() { const next = result.commit(); feedStates.set(location, next); return next; } };
}
