// storage/bookJson.js
// book.json of a book folder (plan "Books"): { format: "majestictab_book", version: 1, book: { title, artist, album, ids },
// pdfs: { <sha256>: { label, pages } }, ignored: [], index: { scores: { <file>: { size, sha256 } } } }. The index, as in song.json, lets a
// reader know a PDF's fingerprint without reading it. It does not list its slices: the child folders are the slices. Same
// reading and writing rules as song.json (songJson.js): unreadable files are never replaced, unknown fields are kept, writes use
// ifVersion and merge on a conflict (pdfs and ignored are unioned, the book fields take the writer's value where it changed them).
import { formatOps, readFormatFile, saveFormatFile, stableStringify, JsonDocError } from './songJson.js';

export const BOOK_FORMAT = 'majestictab_book';
export const BOOK_VERSION = 1;
const SHA256 = /^[0-9a-f]{64}$/;
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export const newBookJson = () => ({ format: BOOK_FORMAT, version: BOOK_VERSION, pdfs: {}, ignored: [] });

/** The book's PDFs that `doc` records no fingerprint of at their present size. `pdfs` is [{ rel, size }]. */
export const unindexedPdfs = (doc, pdfs) => pdfs.filter((p) => {
    const known = doc?.index?.scores?.[p.rel];
    return !(known?.size === p.size && SHA256.test(known.sha256));
});

/** Records fingerprints on a book.json draft: `entries` is [{ rel, size, sha256 }]. */
export function putBookIndex(doc, entries) {
    const index = isObj(doc.index) ? doc.index : {};
    const scores = isObj(index.scores) ? index.scores : {};
    for (const e of entries) scores[e.rel] = { size: e.size, sha256: e.sha256 };
    doc.index = { ...index, scores };
    return doc;
}

const OPS = formatOps('book');
export const readBookJson = (store, folder) => readFormatFile(store, `${folder}/book.json`, OPS.parse);
export const saveBookJson = (store, folder, args) => saveFormatFile(store, `${folder}/book.json`, args, OPS);

export async function updateBookJson(store, folder, change) {
    const stored = await readBookJson(store, folder);
    if (stored && (!stored.doc || stored.readOnly)) throw new JsonDocError(`${folder}/book.json cannot be read by this version of the app, so it was not changed`);
    const base = stored ? stored.doc : null;
    const draft = clone(base) || newBookJson();
    const next = change(draft) || draft;
    if (stableStringify(next) === stableStringify(base)) return { doc: base, version: stored?.version ?? null, merged: false, unchanged: true };
    return saveBookJson(store, folder, { base, baseVersion: stored ? stored.version : null, next });
}
