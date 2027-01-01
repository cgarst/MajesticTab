// utils/emptyVoices.js
// Guitar Pro 7+ writes four voices for every bar and marks the unused ones -1. alphaTab builds a voice and a filler beat for
// each of those, which for a long song is half of its model. This takes out the voices no bar of a staff uses.
//
// Every bar of a staff keeps the same number: alphaTab follows a voice into the next bar by its index, and fails when the next
// bar has fewer. A voice before a used one stays too, since its place says which voice the next one is.

const GPIF = 'Content/score.gpif';
const UNUSED = '-1';
const ids = (text) => text.trim().split(/\s+/).filter(Boolean);

/** The score.gpif text without the voices a staff never uses, or null when there are none or its bars are not laid out as expected. */
export function trimGpifVoices(xml) {
    const voicesOf = new Map(); // bar id -> its voice ids
    for (const [, id, body] of xml.matchAll(/<Bar id="(\d+)"[^>]*>([\s\S]*?)<\/Bar>/g)) {
        const voices = body.match(/<Voices>([^<]*)<\/Voices>/);
        if (!voices || voicesOf.has(id)) return null;
        voicesOf.set(id, ids(voices[1]));
    }
    // A master bar lists one bar for each staff, always in the same order
    const keep = []; // staff -> how many voices its bars keep
    const staffOf = new Map();
    let staves = null;
    for (const [, list] of xml.matchAll(/<Bars>([^<]*)<\/Bars>/g)) {
        const bars = ids(list);
        staves ??= bars.length;
        if (bars.length !== staves) return null;
        for (const [staff, id] of bars.entries()) {
            const voices = voicesOf.get(id);
            if (!voices || staffOf.has(id)) return null;
            staffOf.set(id, staff);
            keep[staff] = Math.max(keep[staff] || 1, voices.findLastIndex((v) => v !== UNUSED) + 1);
        }
    }
    let trimmed = false;
    const out = xml.replace(/(<Bar id="(\d+)"[^>]*>[\s\S]*?<Voices>)([^<]*)(?=<\/Voices>)/g, (all, head, id) => {
        const voices = voicesOf.get(id);
        const count = keep[staffOf.get(id)];
        if (!count || voices.length <= count) return all;
        trimmed = true;
        return head + voices.slice(0, count).join(' ');
    });
    return trimmed ? out : null;
}

/** The bytes to parse for a Guitar Pro file: a copy without unused voices, or the same bytes for any file this does not apply to. */
export function withoutEmptyVoices(bytes) {
    const zip = globalThis.fflate;
    if (bytes?.[0] !== 0x50 || bytes[1] !== 0x4b || !zip?.unzipSync || !zip.zipSync) return bytes;
    try {
        const files = zip.unzipSync(bytes);
        if (!files[GPIF]) return bytes;
        const xml = trimGpifVoices(new TextDecoder('utf-8', { fatal: true }).decode(files[GPIF]));
        if (!xml) return bytes;
        files[GPIF] = new TextEncoder().encode(xml);
        return zip.zipSync(files, { level: 0 }); // read once and dropped, so not worth compressing
    } catch { return bytes; }
}
