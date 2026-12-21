// provenance.js
// Where a tab or an audio file came from, as the library keeps it. The shape is MusicPackSpec section 6.5 (`provenance`):
// `{ method, tool?, service?, date?, note? }`, a claim by the writer and informational only. The library keeps it in song.json
// (a tab's details, a recording) and stems.json (a stem), and an exported pack carries it as the spec says.
//
// A web address is never kept here, nor an access token: the spec has no field for one, and a provider's address can carry a
// token. Name the service instead. `sourceUrl` of a tab stays where it was, library-only.

const FIELDS = ['method', 'tool', 'service', 'note'];
const MAX = 200;
const ADDRESS = /[a-z][a-z0-9+.-]*:\/\//i;
const DATE = /^\d{4}-\d{2}-\d{2}/;

const text = (v) => (typeof v === 'string' && v.trim() && !ADDRESS.test(v) ? v.trim().slice(0, MAX) : null);

/** Today as YYYY-MM-DD, on this device's clock. */
export const today = (now = new Date()) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

/** What is kept of a raw object: only the spec's fields, with no address in any of them. Null when nothing is left. */
export function cleanProvenance(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    for (const k of FIELDS) { const v = text(raw[k]); if (v) out[k] = v; }
    if (typeof raw.date === 'string' && DATE.test(raw.date)) out.date = raw.date.slice(0, 25);
    return Object.keys(out).length ? out : null;
}

/** A provenance from the given facts, dated today unless a date is given. Null when `method` is missing. */
export function makeProvenance({ method, tool, service, note, date } = {}, now = new Date()) {
    if (!text(method)) return null;
    return cleanProvenance({ method, tool, service, note, date: date || today(now) });
}

/**
 * What a tab file says about itself when it is added to the library: downloaded when it carries the website it came from
 * (`sourceWebsite`, or the host of `sourceUrl`), otherwise supplied by the person. An explicit `provenance` wins.
 */
export function tabProvenance(file, now = new Date()) {
    const given = cleanProvenance(file?.provenance);
    if (given) return given;
    let service = text(file?.sourceWebsite);
    if (!service && typeof file?.sourceUrl === 'string') { try { service = new URL(file.sourceUrl).hostname.replace(/^www\./, '') || null; } catch { /* not an address */ } }
    return service || file?.sourceUrl ? makeProvenance({ method: 'downloaded', service: service || undefined }, now) : makeProvenance({ method: 'supplied' }, now);
}

/**
 * What an audio file says about itself when it is added: from a service when it carries the service it came from
 * (`sourceWebsite`, or the host of `sourceUrl`), otherwise supplied by the person. An explicit `provenance` wins.
 */
export function audioProvenance(file, now = new Date()) {
    const tab = tabProvenance(file, now);
    return tab?.method === 'downloaded' ? makeProvenance({ method: 'service', service: tab.service, date: tab.date }, now) : tab;
}
