// storage/changeFeed.js
// The engine side of the contract's `changesSince`: find what changed in a store since this device last looked, using the
// store's change feed when it has one and a full list() diffed against the device's baseline when it does not.
//
// The device keeps, per location, a snapshot of what it last saw ({ path: version }) and one opaque feed token. Both live
// on the device only (a token is never written to the store). `detectChanges` returns the changes and the next snapshot
// and token; the caller saves them with `commit()` once it has acted on the changes, so an interrupted sync sees the same
// changes again instead of losing them.
import { CAPABILITIES, checkStorePrefix } from './contract.js';

/** Compares a full listing with the last snapshot: a new or different version is 'changed', a path no longer listed is 'removed'. */
export function diffListing(entries, known) {
    const changes = [];
    const seen = new Set();
    for (const entry of entries) {
        seen.add(entry.path);
        if (known[entry.path] !== entry.version) changes.push({ path: entry.path, kind: 'changed' });
    }
    for (const path of Object.keys(known)) if (!seen.has(path)) changes.push({ path, kind: 'removed' });
    return changes;
}

/**
 * What changed under `prefix` since `state` ({ files: { path: version }, token } or null for a first look).
 * Returns { changes, full, commit }: `full` is true when a full list() was needed; `commit()` returns the state to save.
 *
 * With a feed, the snapshot is advanced from the feed's answer alone (a changed path is re-stat'ed for its version), so a
 * quiet store costs one call. Without a feed, or when the feed says "unknown", the listing is the truth.
 */
export async function detectChanges(store, state, { prefix = '' } = {}) {
    checkStorePrefix(prefix);
    const known = state?.files ?? {};
    const hasFeed = !!store.capabilities?.[CAPABILITIES.changeFeed] && typeof store.changesSince === 'function';
    let answer = null;
    if (hasFeed) {
        // a feed that fails is the same as one that does not know: fall back to the listing
        try { answer = await store.changesSince(state?.token ?? null); } catch { answer = null; }
    }
    const nextToken = answer?.token ?? null;

    if (!answer || answer.changes === null) {
        const entries = await store.list(prefix);
        const changes = diffListing(entries, prefix ? scoped(known, prefix) : known);
        const files = { ...(prefix ? outside(known, prefix) : {}), ...Object.fromEntries(entries.map((e) => [e.path, e.version])) };
        return { changes, full: true, commit: () => ({ files, token: nextToken }) };
    }

    const wanted = answer.changes.filter((c) => c.path.startsWith(prefix));
    const files = { ...known };
    const changes = [];
    for (const { path, kind } of wanted) {
        if (kind === 'removed') {
            if (path in files) { delete files[path]; changes.push({ path, kind: 'removed' }); }
            continue;
        }
        const entry = await store.stat(path);
        if (!entry) {
            // reported changed but already gone: the feed was ahead of us
            if (path in files) { delete files[path]; changes.push({ path, kind: 'removed' }); }
            continue;
        }
        if (files[path] !== entry.version) { files[path] = entry.version; changes.push({ path, kind: 'changed' }); }
    }
    return { changes, full: false, commit: () => ({ files, token: nextToken }) };
}

const scoped = (known, prefix) => Object.fromEntries(Object.entries(known).filter(([p]) => p.startsWith(prefix)));
const outside = (known, prefix) => Object.fromEntries(Object.entries(known).filter(([p]) => !p.startsWith(prefix)));
