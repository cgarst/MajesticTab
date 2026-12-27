// storage/bookJson.js
// book.json of a book folder (plan "Books"): { format: "majestictab_book", version: 1, book: { title, artist, album, ids },
// pdfs: { <sha256>: { label, pages } }, ignored: [], index: { scores: { <file>: { size, sha256 } } } }. The index, as in song.json, lets a
// reader know a PDF's fingerprint without reading it. It does not list its slices: the child folders are the slices. Same
// reading and writing rules as song.json (songJson.js): unreadable files are never replaced, unknown fields are kept, writes use
// ifVersion and merge on a conflict.
import {
    parseFormatFile, serializeFormatFile, readFormatFile, saveFormatFile, mergeStringSets, same, stableStringify, JsonDocError,
} from './songJson.js';

export const BOOK_FORMAT = 'majestictab_book';
export const BOOK_VERSION = 1;
const SHA256 = /^[0-9a-f]{64}$/;
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export const newBookJson = () => ({ format: BOOK_FORMAT, version: BOOK_VERSION, pdfs: {}, ignored: [] });

export function parseBookJson(text) {
    const parsed = parseFormatFile(text, BOOK_FORMAT, BOOK_VERSION);
    if (!parsed.doc) return parsed;
    const { doc, problems } = parsed;
    if (!isObj(doc.pdfs)) { if (doc.pdfs !== undefined) problems.push('pdfs-not-an-object'); doc.pdfs = {}; }
    if (!Array.isArray(doc.ignored)) { if (doc.ignored !== undefined) problems.push('ignored-not-an-array'); doc.ignored = []; }
    if (doc.book !== undefined && !isObj(doc.book)) { problems.push('book-not-an-object'); delete doc.book; }
    for (const key of Object.keys(doc.pdfs)) if (!SHA256.test(key)) problems.push(`pdf-key-not-sha256:${key}`);
    return parsed;
}

export const serializeBookJson = (doc) => serializeFormatFile(doc, ['format', 'version', 'book', 'pdfs', 'ignored', 'index']);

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

function mergeFields(base = {}, ours = {}, theirs = {}) {
    const out = { ...theirs };
    for (const k of new Set([...Object.keys(base), ...Object.keys(ours)])) {
        const v = same(ours[k], base[k]) ? theirs[k] : ours[k];
        if (v === undefined) delete out[k]; else out[k] = v;
    }
    return out;
}

/** Three-way merge like mergeSongJson: pdfs and ignored are unioned; the book fields take our value where we changed it. */
export function mergeBookJson(base, ours, theirs) {
    const b = base || newBookJson();
    const out = clone(theirs);
    const book = mergeFields(b.book, ours.book, theirs.book);
    if (Object.keys(book).length) out.book = clone(book); else delete out.book;
    const pdfs = {};
    const keys = new Set([...Object.keys(b.pdfs || {}), ...Object.keys(ours.pdfs || {}), ...Object.keys(theirs.pdfs || {})]);
    for (const k of keys) {
        const inB = k in (b.pdfs || {}), inO = k in (ours.pdfs || {}), inT = k in (theirs.pdfs || {});
        if (inB && !inO) continue;
        if (inO && inT) pdfs[k] = same(ours.pdfs[k], b.pdfs?.[k]) ? theirs.pdfs[k] : mergeFields(b.pdfs?.[k], ours.pdfs[k], theirs.pdfs[k]);
        else if (inO) pdfs[k] = ours.pdfs[k];
        else if (inT) pdfs[k] = theirs.pdfs[k];
    }
    out.pdfs = clone(pdfs);
    out.ignored = mergeStringSets(b.ignored, ours.ignored, theirs.ignored);
    if (isObj(ours.index?.scores) || isObj(theirs.index?.scores)) out.index = { ...theirs.index, scores: mergeFields(b.index?.scores, ours.index?.scores, theirs.index?.scores) };
    return out;
}

const OPS = { parse: parseBookJson, merge: mergeBookJson, serialize: serializeBookJson };
export const readBookJson = (store, folder) => readFormatFile(store, `${folder}/book.json`, parseBookJson);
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
