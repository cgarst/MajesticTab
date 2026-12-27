// storage/bookFolderAdd.js
// Books in the folder library (plan "Books", decided 2026-11-28):
//   - a book is `<Artist>/<Album>/Books/<name>/` (custom music: `Custom Music/[<folder>/]Books/<name>/`) holding its PDF and a book.json (title, artist, album, and the
//     PDF's label under its sha256), as the conversion writes it
//   - a slice is a song folder inside its book, `<book>/<Song>/`, whose song.json names a page range of the book's PDF by its sha256
//   - an album song's page range of the album's book lives in that song's own song.json (a tab keyed by the PDF's sha256 with its pages); the PDF stays once, in the book
// Every file is written create-only and checked after writing; book.json and song.json go through their merge-on-conflict writers. Nothing is replaced or deleted.
// Pure with respect to the app: works on any store of contract.js.
import { ConflictError } from './contract.js';
import { cleanLayoutName, uniqueName, foldName, RESERVED_IN_SONG } from './layoutNames.js';
import { updateSongJson } from './songJson.js';
import { readBookJson, updateBookJson, putBookIndex } from './bookJson.js';
import { songFolderFor } from './songFolderAdd.js';
import { sha256 } from '../mpak/core/index.js';

const text = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const toBytes = (d) => (d instanceof Uint8Array ? d : new Uint8Array(d));
const childNames = async (store, dir) => new Set((await store.list(`${dir}/`)).map((e) => foldName(e.path.slice(dir.length + 1).split('/')[0])));

/** The folder that holds an album's books (`<Artist>/<Album>/Books`, custom: `Custom Music/[<folder>/]Books`), with the spelling of folders already there. */
export function booksFolderFor(meta, known = []) {
    const { path } = songFolderFor({ ...meta, title: 'x' }, known);
    return `${path.slice(0, path.lastIndexOf('/'))}/Books`;
}

/**
 * Adds a book: its PDF and book.json. When a book of the album already holds the same PDF (same sha256), that book is returned and nothing is written.
 * @param req { artist, album, isCustom?, folderPath?, name (the book's title), pdf: { name, data }, label?, tuning?, stringCount?, known: song folder paths, books: book folder paths }
 * @returns { ok: true, path, pdf: { file, sha256 }, created } | { ok: false, reason, path }
 */
export async function addBookToFolder(store, { artist, album, isCustom = false, folderPath = null, name, pdf, label = null, tuning = null, stringCount = null, known = [], books = [] }) {
    const bytes = toBytes(pdf.data);
    if (!bytes.byteLength) return { ok: false, reason: 'empty-file', path: null };
    const hash = await sha256(bytes);
    const parent = booksFolderFor({ artist, album, isCustom, folderPath }, [...known, ...books]);
    for (const b of books.filter((p) => p.startsWith(`${parent}/`) && !p.slice(parent.length + 1).includes('/'))) {
        const doc = (await readBookJson(store, b).catch(() => null))?.doc;
        if (doc?.pdfs?.[hash]) {
            const file = (await store.list(`${b}/`)).find((e) => !e.path.slice(b.length + 1).includes('/') && /\.pdf$/i.test(e.path));
            return { ok: true, path: b, pdf: { file: file ? file.path.slice(b.length + 1) : null, sha256: hash }, created: false };
        }
    }
    const title = text(name) || text(pdf.name).replace(/\.pdf$/i, '') || 'Book';
    const dir = uniqueName(cleanLayoutName(title, { kind: 'folder', fallback: 'Book' }), await childNames(store, parent), { kind: 'folder' });
    const path = `${parent}/${dir}`;
    const file = cleanLayoutName(text(pdf.name) || `${title}.pdf`, { kind: 'file', fallback: 'Book.pdf' });
    try {
        await store.write(`${path}/${file}`, bytes, { ifVersion: null });
        const back = await store.stat(`${path}/${file}`);
        if (!back || (back.size != null && back.size !== bytes.byteLength)) throw new Error(`${file} could not be checked after it was written`);
        await updateBookJson(store, path, (doc) => {
            doc.book = { ...(doc.book || {}), title };
            if (!isCustom && text(artist)) doc.book.artist = text(artist);
            if (!isCustom && text(album)) doc.book.album = text(album);
            if (text(tuning)) doc.book.tuning = text(tuning);
            if (Number.isInteger(stringCount) && stringCount > 0) doc.book.stringCount = stringCount;
            doc.pdfs[hash] = { ...(doc.pdfs[hash] || {}), label: text(label) || file.replace(/\.pdf$/i, '') };
            putBookIndex(doc, [{ rel: file, size: bytes.byteLength, sha256: hash }]);
        });
    } catch (err) { return { ok: false, reason: err instanceof ConflictError ? 'conflict' : (err?.message || 'error'), path }; }
    return { ok: true, path, pdf: { file, sha256: hash }, created: true };
}

/**
 * Adds slices to a book: a song folder per entry inside the book, whose song.json names the page range of the book's PDF.
 * @param entries [{ title, startPage, endPage, tuning?, stringCount? }]
 * @returns { ok, added: [path], failed: [{ title, reason }] }
 */
export async function addSlicesToBook(store, bookPath, pdfSha, entries = []) {
    const taken = await childNames(store, bookPath);
    for (const r of [...RESERVED_IN_SONG, 'sync']) taken.add(r);
    const added = [], failed = [];
    for (const e of entries) {
        const title = text(e.title) || 'Untitled';
        const dir = uniqueName(cleanLayoutName(title, { kind: 'folder', fallback: 'Untitled' }), taken, { kind: 'folder' });
        taken.add(foldName(dir));
        try {
            await updateSongJson(store, `${bookPath}/${dir}`, (doc) => {
                const tab = { label: `${title} (pp. ${e.startPage}-${e.endPage})`, startPage: e.startPage, endPage: e.endPage };
                if (text(e.tuning)) tab.tuning = text(e.tuning);
                if (Number.isInteger(e.stringCount) && e.stringCount > 0) tab.stringCount = e.stringCount;
                doc.tabs[pdfSha] = tab;
                doc.defaultTab = pdfSha;
            }, { baseline: null });   // a new folder: create only
            added.push(`${bookPath}/${dir}`);
        } catch (err) { failed.push({ title, reason: err instanceof ConflictError ? 'conflict' : (err?.message || 'error') }); }
    }
    return { ok: !failed.length, added, failed };
}

/** Sets an album song's page range of its album's book: a tab in the song's own song.json keyed by the PDF's sha256. It becomes the default tab when the song has none. */
export async function setSongBookPages(store, songPath, pdfSha, { startPage, endPage, label = null, makeDefault = true } = {}) {
    try {
        const saved = await updateSongJson(store, songPath, (doc) => {
            const prev = doc.tabs[pdfSha] && typeof doc.tabs[pdfSha] === 'object' ? doc.tabs[pdfSha] : {};
            doc.tabs[pdfSha] = { ...prev, ...(text(label) ? { label: text(label) } : {}), startPage, endPage };
            if (makeDefault && !doc.defaultTab) doc.defaultTab = pdfSha;
        });
        return { ok: true, defaultTab: saved?.doc?.defaultTab ?? null };
    } catch (err) { return { ok: false, reason: err instanceof ConflictError ? 'conflict' : (err?.message || 'error') }; }
}
