// storage/songView.js
// What the page asks of a song view. The view itself (one song from the .mpak parts, loose files, song.json and sync/ files of a folder) is made by
// the native read: build/tauri/library-read/src/merge.rs, whose header comment has the merge rules.

/** A loose text tab: a .txt score at the song folder's top level. It is edited in place, so it is known by its name, not its sha256. */
export const isTextTabRel = (rel) => typeof rel === 'string' && !rel.includes('/') && /\.txt$/i.test(rel);
/** The id of a text tab: `file:` and its name in the song folder (a sha256 never looks like this). */
export const textTabId = (rel) => `file:${rel}`;
export const isTextTabId = (id) => typeof id === 'string' && id.startsWith('file:');

/** The recording id of a stem group folder: `sg-<folder name>`, with characters a spec recording id does not allow turned into `-` and a short hash of the name added then. merge.rs `stem_group_id` is the same rule. */
export function stemGroupId(dir) {
    const slug = dir.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40);
    if (slug === dir) return `sg-${slug}`;
    let h = 2166136261;
    for (const ch of dir) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    return `sg-${slug}-${h.toString(16).padStart(8, '0')}`;
}

/**
 * The sync of `recordingId` for `scoreSha`: its own, or (stage 1's read-through) a bar-anchored sync made for the default tab's
 * score. Returns the view's sync entry, with `borrowedFrom` set for the second case, or null.
 */
export function syncFor(view, recordingId, scoreSha, seen = new Set()) {
    const rec = view.recordings.find((r) => r.id === recordingId);
    if (!rec || seen.has(rec.id)) return null;
    seen.add(rec.id);
    const own = rec.syncs.find((s) => s.score === scoreSha);
    if (own) return own;
    const def = view.defaultTab && view.defaultTab !== scoreSha ? rec.syncs.find((s) => s.score === view.defaultTab && s.anchorType === 'bar') : null;
    if (def) return { ...def, borrowedFrom: view.defaultTab };
    if (rec.stemOf) return syncFor(view, rec.stemOf, scoreSha, seen);
    return null;
}
