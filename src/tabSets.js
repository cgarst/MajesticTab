// tabSets.js
// Tabs that belong together. A pack can hold several scores of one song that are one set: the tablature and the notation of
// each part from one publisher. The pack says so with `origin` on each score (MusicPackSpec section 6.4). The library keeps
// two fields on each tab option:
//   origin     the pack's `origin`, a label for people
//   variantOf  the id of the head tab of the set, on every tab of the set except the head
// The library list and the picker show only the heads. The player's Tabs menu lists the whole set. The pure functions here
// work on plain objects and touch no storage, so a pack's import and the screens share one rule.

const isStr = (v) => typeof v === 'string' && v.length > 0;

/**
 * Links the tabs of ONE pack into sets. `entries` are `{ id, origin }` in the pack's score order, the primary score first.
 * Scores with the same `origin` (byte for byte) are a set of two or more; its head is the primary score when it is in the
 * set, otherwise the first score of the set. Returns a Map from each variant's id to its head's id. A score with no origin,
 * or a set of one, stays alone and is not in the map.
 */
export function linkSets(entries) {
    const byOrigin = new Map();
    for (const e of entries || []) {
        if (!e || !isStr(e.id) || !isStr(e.origin)) continue;
        if (!byOrigin.has(e.origin)) byOrigin.set(e.origin, []);
        byOrigin.get(e.origin).push(e.id);
    }
    const variantOf = new Map();
    for (const ids of byOrigin.values()) {
        if (ids.length < 2) continue;
        for (const id of ids.slice(1)) variantOf.set(id, ids[0]);
    }
    return variantOf;
}

/**
 * Reads the sets of a song's tab options. A `variantOf` that names a missing tab, the tab itself, or another variant is
 * ignored, so a broken link leaves a tab standing alone and never hides it. Returns
 * `{ heads, variantsOf, headIdOf }`: `heads` are the tabs to list (standalone tabs and set heads, in order), `variantsOf` maps
 * a head's id to its variants, and `headIdOf` maps every tab id to the id of the head of its set (its own id for a head).
 */
export function resolveSets(tabOptions) {
    const tabs = Array.isArray(tabOptions) ? tabOptions.filter((t) => t && isStr(t.id)) : [];
    const byId = new Map(tabs.map((t) => [t.id, t]));
    const isHeadLike = (t) => !isStr(t.variantOf);
    const headIdOf = new Map();
    const variantsOf = new Map();
    const heads = [];
    for (const t of tabs) {
        const head = isStr(t.variantOf) && t.variantOf !== t.id ? byId.get(t.variantOf) : null;
        if (head && isHeadLike(head)) {
            headIdOf.set(t.id, head.id);
            if (!variantsOf.has(head.id)) variantsOf.set(head.id, []);
            variantsOf.get(head.id).push(t);
        } else {
            headIdOf.set(t.id, t.id);
            heads.push(t);
        }
    }
    return { heads, variantsOf, headIdOf };
}

/** The tabs to list for a song: its standalone tabs and the heads of its sets. */
export function visibleTabs(song) {
    return resolveSets(song?.tabOptions).heads;
}
