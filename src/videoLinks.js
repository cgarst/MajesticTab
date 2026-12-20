// videoLinks.js
// Links to videos that come with a tab (a Classtab piece lists some). They are only links: the app plays nothing, a press opens
// the address in the browser. They are kept in the tab's details in song.json and never written into an exported pack.

const MAX_LINKS = 12;

/** The links worth keeping: web addresses only, each with a short name, no repeats. Anything else is dropped. */
export function cleanVideoLinks(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
        const raw = typeof item?.url === 'string' ? item.url.trim() : '';
        let url;
        try { url = new URL(raw); } catch { continue; }
        if (!/^https?:$/.test(url.protocol) || seen.has(url.href)) continue;
        seen.add(url.href);
        const performer = typeof item.performer === 'string' ? item.performer.trim().slice(0, 120) : '';
        out.push(performer ? { performer, url: url.href } : { url: url.href });
        if (out.length === MAX_LINKS) break;
    }
    return out;
}
