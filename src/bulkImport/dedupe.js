// bulkImport/dedupe.js
// What Bulk import already knows of a file: its exact bytes anywhere in the library (not offered again), or an older version
// of it on the song it is paired with (same file name, other bytes: offered as a replacement). Pure, over the library's views.
import { cleanLayoutName, foldName } from '../storage/layoutNames.js';

const HEX = /^[0-9a-f]{64}$/;
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
/** The sha256 of a score's bytes: its id, or for a loose text tab (whose id is its name) the hash kept beside it. */
const bytesHash = (s) => (HEX.test(s.sha256 || '') ? s.sha256 : HEX.test(s.hash || '') ? s.hash : null);

/** sha256 -> the first view (song or book) that holds those bytes. */
export function libraryHashes(views) {
    const held = new Map();
    const add = (hash, view) => { if (hash && !held.has(hash)) held.set(hash, view); };
    for (const v of views || []) {
        if (v.kind === 'book') for (const pdf of v.bookInfo?.pdfs || []) add(pdf.sha256, v);
        else for (const s of v.scores || []) add(bytesHash(s), v);
    }
    return held;
}

/**
 * The tab of a song that a file is a changed version of: a file of its own in the song folder (not inside a pack or a book),
 * named as the file is or labelled with its name, with other bytes. Returns { path, rel } or null.
 */
export function changedTab(view, fileName, hash) {
    if (!view || !hash) return null;
    const asFile = foldName(cleanLayoutName(fileName, { kind: 'file', fallback: 'Score' }));
    const asLabel = foldName(fileName);
    const own = (view.scores || []).filter((s) => s.sources?.length === 1 && ['loose', 'tab-folder'].includes(s.sources[0].kind) && bytesHash(s) && bytesHash(s) !== hash);
    const hit = own.find((s) => foldName(baseName(s.sources[0].path)) === asFile) || own.find((s) => s.label && foldName(s.label) === asLabel);
    return hit ? { path: view.path, rel: hit.sources[0].path } : null;
}
