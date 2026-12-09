// storage/songFolderMerge.js
// The song as a runtime merge (plan "The song as a runtime merge"): one song view built from the .mpak parts of a folder, its loose
// scores, the loose audio song.json names, and song.json with its sync/ files. Nobody writes the merge: nothing here writes to the
// store, and nothing is written into an exported .mpak. Unwired (stage 4); the reader is injected so tests use fakes.
//
// Merge rules (spec 6.2, plan):
//  - the same score sha256 is one score (a pack's and a loose copy are two sources of it);
//  - the same recording source (a YouTube videoId, an audio sha256) is one recording, stored once, with every sync file it had;
//  - two sync files for the same recording and score that disagree keep BOTH: the second becomes an extra recording on the same
//    sources (`alternateSyncOf`). No "newest wins". Identical points are one sync with both origins listed;
//  - packs with different ids in one folder are one song;
//  - a tab folder (a subfolder with one score, see songFolderReconcile.js) holds one tab of the song: its score is a score like any other (the
//    same sha256 as a loose file or a pack score is one score, with one more source), and its `sync/*.json` files are that score's mappings, read
//    without song.json naming them. A mapping file that records a score sha256 (`scoreSha256`, or a 64-hex `score`) which is no longer the
//    score's: the score gets `mappingStale: true`, the mapping is still used, never dropped and never rewritten. `tabs` in song.json may be
//    keyed by sha256 or by the tab folder's name; both are applied (the folder name last). The UI wording is not decided here.
//  - a stem group (a folder with stems.json, see songFolderReconcile.js) is one recording with role `stem`: id `sg-<folder name>` (characters the spec's
//    recording ids do not allow become `-`, with a short hash of the name added then), `sources` the group's stem files (paths relative to the song folder),
//    `stems` the same files in the spec's stem shape ({ id, label, sources, stem: { instrument } }), `stemGroup` { dir, mix, stems }, `origins`
//    [{ kind: 'stems-folder', dir, file }]. It is never merged with another recording (it has no source in common with one by construction). stems.json
//    is app-side: nothing here writes it, nothing puts it in an exported pack. song.json records only the pick (`selected`). A stems.json that cannot be
//    read gives no recording (a problem, and its files are not listed as stray); a listed file that is gone is `missing`; an audio file in the folder that
//    stems.json does not list is unmapped audio (rel path `<folder>/<file>`).
//  - song.json's removed list hides what a pack provides (packs are read-only); ignored hides files from the unmapped list.
//
// Choices where stage 2 left a decision open (the option that changes less behaviour was taken):
//  - A book folder is merged like a song from its non-PDF files (kind 'book'); its PDFs are `pdfs` of the view, never tabs of the book. book.json
//    holds no song fields, so a book's recordings and sync files need song.json, which a book folder may not have (both markers are flagged).
//  - A text tab (.txt, .abc, .atex) is a score by extension (decided 2026-11-24; see songFolderReconcile.js).
//  - Sync files song.json does not name are listed (`unnamedSync`) and not used: upkeep decides, nothing is adopted silently.
//  - A re-saved score (new hash) leaves its sync file and tab entry pointing at a hash no score has: they are listed under
//    `orphaned`, never carried over by guess.
//  - A bar-anchored sync of the default tab's score is read through to the song's other scores (the stage 1 behaviour), see syncFor.
//  - The label of a second, disagreeing sync is not worded here: the view says `alternateSyncOf`; the interface chooses the words.
//  - A recording id with a colon (the plan's "yt:abc123") is kept exactly as given, and reported by songJson.js as not spec-safe.
import { readIfExists, textDecoder } from './contract.js';
import { readSongJson } from './songJson.js';
import { readBookJson } from './bookJson.js';
import { readStemsJson } from './stemsJson.js';
import { flattenStemLayer } from '../mpak/stemLayer.js';
import { stableStringify } from './songJson.js';

/** A loose text tab: a .txt score at the song folder's top level. It is edited in place, so it is known by its name, not its sha256. */
export const isTextTabRel = (rel) => typeof rel === 'string' && !rel.includes('/') && /\.txt$/i.test(rel);
/** The id of a text tab: `file:` and its name in the song folder (a sha256 never looks like this). */
export const textTabId = (rel) => `file:${rel}`;
export const isTextTabId = (id) => typeof id === 'string' && id.startsWith('file:');

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const SYNC_ANCHORS = new Set(['bar', 'tick', 'pdf', 'text']);
const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
const fileExt = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; };
const FORMAT_OF_EXT = { atex: 'alphatex', mid: 'midi' };

/** The recording id of a stem group folder: `sg-<folder name>`, with characters a spec recording id does not allow turned into `-` and a short hash of the name added then. */
export function stemGroupId(dir) {
    const slug = dir.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40);
    if (slug === dir) return `sg-${slug}`;
    let h = 2166136261;
    for (const ch of dir) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    return `sg-${slug}-${h.toString(16).padStart(8, '0')}`;
}

/** A sync file's own check (shape only; ids are not required to be spec-safe here, see the note on colon ids). */
export function checkSyncData(data) {
    if (!isObj(data)) return 'not an object';
    if (data.version !== 1) return 'unsupported version';
    if (!SYNC_ANCHORS.has(data.anchorType)) return 'unknown anchorType';
    if (!Array.isArray(data.points)) return 'points is not an array';
    return null;
}
const canon = (data) => stableStringify({ anchorType: data.anchorType, points: data.points });

/** The identity of one recording source: what makes two recordings "the same source". null for a source type we do not know. */
function sourceKey(src, ctx) {
    if (!isObj(src)) return null;
    if (src.type === 'youtube' && src.videoId) return `yt:${src.videoId}`;
    if (src.type === 'file') {
        if (src.sha256) return `a:${src.sha256}`;
        return ctx.pack ? `pf:${ctx.pack}#${src.path}` : `f:${src.path}`;   // no hash: identified by place, so two of them never merge by accident
    }
    if (src.type === 'url' && src.url) return `url:${src.url}`;
    if (src.type === 'embedded') return `emb:${ctx.scoreSha ? ctx.scoreSha(src.score) : (ctx.pack || 'song')}`;
    return null;
}

/**
 * What the library lists of a book: { title, pdfs: [{ rel, label, pages }] }. A book's PDFs are not hashed when the tree is read (they can be large), so book.json's
 * per-PDF label and page count (keyed by sha256) are used only when the book holds one PDF and book.json describes one; otherwise the label is the file name.
 */
function bookInfoOf(pdfRels, bookDoc, segs) {
    const rels = [...pdfRels].sort();
    const described = Object.values(bookDoc?.pdfs || {});
    const only = rels.length === 1 && described.length === 1 && isObj(described[0]) ? described[0] : null;
    return {
        title: typeof bookDoc?.book?.title === 'string' && bookDoc.book.title ? bookDoc.book.title : segs[segs.length - 1],
        pdfs: rels.map((rel) => ({
            rel, label: (only && typeof only.label === 'string' && only.label) || rel.slice(rel.lastIndexOf('/') + 1).replace(/\.pdf$/i, ''),
            pages: only && Number.isInteger(only.pages) ? only.pages : null,
            sha256: only ? Object.keys(bookDoc.pdfs)[0] : null,   // known without hashing only for a book of one described PDF
        })),
    };
}

/**
 * Builds the song view. Pure: everything it needs is passed in.
 * @param input.path         the song folder path
 * @param input.files        [{ rel, size }] visible files of the folder
 * @param input.parts        reconcile's `parts` for the folder
 * @param input.songJson     result of readSongJson (or null when there is none)
 * @param input.packs        [{ rel, summary, error }]
 * @param input.syncData     { [rel]: parsed sync file | { error } } for the files song.json names
 * @param input.tabSyncData  { [rel]: parsed sync file | { error } } for the `<Tab>/sync/*.json` files of the tab folders (`parts.tabFolders`)
 * @param input.stemsData    { [dir]: { doc, problems, readOnly } | { error } } for the stem groups (`parts.stemGroups`): the parsed stems.json of each
 * @param input.scoreHashes  { [rel]: sha256 } of loose scores
 * @param input.book         null, or { path, doc, problems, pdfs: [{ rel, sha256 }] } when the folder is a slice of a book
 * @param input.kind         'song' (default) or 'book': a book folder is merged like a song from its non-PDF files; its PDFs are listed under `pdfs`, not as scores
 * @param input.bookDoc      for kind 'book': the parsed book.json, or null
 */
export function buildSongView({ path, files = [], parts, songJson = null, packs = [], syncData = {}, tabSyncData = {}, stemsData = {}, scoreHashes = {}, book = null, kind = 'song', bookDoc = null, albumBooks = [] }) {
    const problems = [];
    if (songJson && !songJson.doc) problems.push({ code: 'song-json-unreadable', detail: songJson.problems });
    else if (songJson?.readOnly) problems.push({ code: 'song-json-newer-version' });
    // song.json records only the pick of a stem group: its id is no entry of `recordings`, so parse's "selected-unknown-recording" does not apply to it (the view checks `selected` itself below)
    for (const p of songJson?.problems || []) if (songJson.doc && !((parts.stemGroups || []).length && typeof p === 'string' && p.startsWith('selected-unknown-recording:sg-'))) problems.push({ code: 'song-json', detail: p });
    const doc = songJson?.doc || null;   // a newer-version file is read as far as it is understood and never written
    const fileByRel = new Map(files.map((f) => [f.rel, f]));
    const segs = path.split('/');
    const over = doc?.song || {};

    // ---- identity: the folder names, with song.json overrides (a slice has no artist or album in its path)
    // A book folder sits at Artist/Album/Books/<name>, so its album and artist are the two names above "Books".
    const bookHome = kind === 'book' && segs.length >= 4 && segs[segs.length - 2] === 'Books';
    const identity = {
        title: over.title ?? segs[segs.length - 1],
        year: Number.isInteger(over.year) ? over.year : null,
        trackNumber: Number.isInteger(over.trackNumber) ? over.trackNumber : null,
        // length (seconds) and disc: app-side song.json fields (decided 2026-11-28), as the old library kept them
        length: Number.isInteger(over.length) && over.length > 0 ? over.length : null,
        disc: Number.isInteger(over.disc) && over.disc > 0 ? over.disc : null,
        // the tuning and string count a custom song or book was given before it had a tab (song.json `song`, book.json `book`); a tab's own details win over them
        tuning: typeof over.tuning === 'string' && over.tuning ? over.tuning : (kind === 'book' && typeof bookDoc?.book?.tuning === 'string' ? bookDoc.book.tuning || null : null),
        stringCount: Number.isInteger(over.stringCount) && over.stringCount > 0 ? over.stringCount : (kind === 'book' && Number.isInteger(bookDoc?.book?.stringCount) ? bookDoc.book.stringCount : null),
        album: over.album ?? (kind === 'book' ? bookDoc?.book?.album : null) ?? (book ? null : bookHome ? segs[segs.length - 3] : kind === 'book' ? null : (segs.length >= 2 ? segs[segs.length - 2] : null)),
        artist: over.artist ?? (kind === 'book' ? bookDoc?.book?.artist : null) ?? (book ? null : bookHome ? segs[segs.length - 4] : kind === 'book' ? null : (segs.length >= 3 ? segs[segs.length - 3] : null)),
        ids: over.ids ?? null,
    };
    if (book && (!over.artist || !over.album)) problems.push({ code: 'slice-needs-artist-and-album' });

    // ---- scores
    const scores = new Map();   // key (sha256 or "pending:<rel>") -> score
    const scoreIdToSha = new Map();   // `${packRel}\n${packScoreId}` -> sha256
    const addScore = (key, base, source) => {
        let s = scores.get(key);
        if (!s) { s = { sha256: base.sha256 ?? null, format: base.format, sources: [], alternates: [], label: base.label }; scores.set(key, s); }
        if (!s.format && base.format) s.format = base.format;
        s.sources.push(source);
        return s;
    };
    const readPacks = [...packs].sort((a, b) => (a.rel < b.rel ? -1 : 1));
    for (const p of readPacks) {
        if (!p.summary) { problems.push({ code: 'pack-unreadable', pack: p.rel, detail: p.error }); continue; }
        for (const w of p.summary.warnings || []) problems.push({ code: 'pack-warning', pack: p.rel, detail: w });
        for (const sc of p.summary.scores) {
            scoreIdToSha.set(`${p.rel}\n${sc.id}`, sc.sha256);
            const s = addScore(sc.sha256, sc, { kind: 'pack', pack: p.rel, packScoreId: sc.id, path: sc.path ?? null, externalPath: sc.externalPath ?? null });
            for (const alt of sc.alternates || []) {
                scoreIdToSha.set(`${p.rel}\n${alt.id}`, alt.sha256);
                if (!s.alternates.some((x) => x.sha256 === alt.sha256)) s.alternates.push({ sha256: alt.sha256, format: alt.format });
            }
        }
    }
    const hashToKey = new Map();   // the real sha256 of a text tab -> its name id (older references by hash still find it)
    for (const rel of [...parts.scores].sort()) {
        const sha = scoreHashes[rel] || null;
        const ext = fileExt(rel);
        if (isTextTabRel(rel)) {
            // A loose text tab is edited in place, so its bytes and sha256 change: its id is its name in the song folder (decided 2026-11-28)
            const id = textTabId(rel);
            const s = addScore(id, { sha256: id, format: FORMAT_OF_EXT[ext] ?? ext }, { kind: 'loose', path: rel });
            s.hash = sha;
            if (sha) hashToKey.set(sha, id);
            continue;
        }
        const s = addScore(sha || `pending:${rel}`, { sha256: sha, format: FORMAT_OF_EXT[ext] ?? ext }, { kind: 'loose', path: rel });
        if (!sha) s.hashPending = true;
    }
    // a MIDI file beside a loose text or PDF score is that score's synth (as in a pack, SPEC: the MIDI of a text or PDF tab), not a tab of its own
    let synthMidi = null;
    {
        const loose = [...scores.entries()].filter(([, s]) => s.sources.some((x) => x.kind === 'loose'));
        const hasTextOrPdf = loose.some(([, s]) => s.format === 'txt' || s.format === 'pdf');
        const midis = loose.filter(([, s]) => s.format === 'midi' && s.sources.every((x) => x.kind === 'loose'));
        if (hasTextOrPdf && midis.length) {
            synthMidi = midis.map(([, s]) => s.sources[0].path).sort()[0];
            for (const [k] of midis) scores.delete(k);
        }
        // the MIDI the person linked (song.json `synthMidi`, a file name in the folder) wins, also beside a score a pack or a book holds
        const linked = typeof doc?.synthMidi === 'string' ? midis.find(([, s]) => s.sources[0].path === doc.synthMidi) : null;
        if (linked) { synthMidi = doc.synthMidi; scores.delete(linked[0]); }
    }
    const folderToKey = new Map();   // tab folder name -> its score's key
    for (const t of parts.tabFolders || []) {
        if (!t.score) continue;
        const sha = scoreHashes[t.score] || null;
        const ext = fileExt(t.score);
        const s = addScore(sha || `pending:${t.score}`, { sha256: sha, format: FORMAT_OF_EXT[ext] ?? ext }, { kind: 'tab-folder', dir: t.dir, path: t.score });
        if (!sha) s.hashPending = true;
        s.folder ??= t.dir;
        folderToKey.set(t.dir, sha || `pending:${t.score}`);
    }
    if (book && doc) {
        for (const [key, entry] of Object.entries(doc.tabs)) {
            const bookKey = isObj(entry) && typeof entry.book === 'string' ? entry.book : key;
            if (!book.doc?.pdfs?.[bookKey]) continue;
            // The PDF is found in the parent folder only, by sha256, and only when the parent has book.json. The "file name second" step of the plan
            // has nothing to go on yet (song.json records no file name for it), so it is not done.
            const pdf = book.pdfs.find((x) => x.sha256 === bookKey) || null;
            const s = addScore(bookKey, { sha256: bookKey, format: 'pdf' }, { kind: 'book', book: book.path, pdf: pdf ? pdf.rel : null });
            s.bookRange = { startPage: entry.startPage ?? null, endPage: entry.endPage ?? null, pdfFound: !!pdf };
            if (!pdf) problems.push({ code: 'book-pdf-missing', book: book.path, sha256: bookKey });
        }
    }
    // an album song's page range of the album's tab book (decided 2026-11-28: it lives in the song's own song.json): a tab entry keyed by (or naming in `book`) a PDF
    // that one of the album's books (`<Album>/Books/*`) holds; the PDF stays once, in the book, found by its sha256
    if (!book && doc && albumBooks.length) {
        for (const [key, entry] of Object.entries(doc.tabs)) {
            if (!isObj(entry) || scores.has(key)) continue;
            const bookKey = typeof entry.book === 'string' ? entry.book : key;
            const b = albumBooks.find((x) => x.doc?.pdfs?.[bookKey]);
            if (!b) continue;
            const pdf = b.pdfs.find((x) => x.sha256 === bookKey) || null;
            const s = addScore(bookKey, { sha256: bookKey, format: 'pdf' }, { kind: 'book', book: b.path, pdf: pdf ? pdf.rel : null });
            s.bookRange = { startPage: entry.startPage ?? null, endPage: entry.endPage ?? null, pdfFound: !!pdf };
            if (!pdf) problems.push({ code: 'book-pdf-missing', book: b.path, sha256: bookKey });
        }
    }
    // tabs: by sha256 first, then by tab folder name (the more specific one is applied last)
    const tabEntries = Object.entries(doc?.tabs || {});
    for (const [key, entry] of [...tabEntries.filter(([k]) => !folderToKey.has(k) || scores.has(k)), ...tabEntries.filter(([k]) => folderToKey.has(k) && !scores.has(k))]) {
        if (!isObj(entry)) continue;
        const s = scores.get(key) ?? scores.get(folderToKey.get(key)) ?? scores.get(hashToKey.get(key));
        if (s && (scores.has(key) || !hashToKey.has(key) || !s.meta)) Object.assign(s, { label: entry.label ?? s.label, meta: entry });   // details under the name id win over ones under the old hash
    }
    const scoreList = [...scores.values()];
    const known = new Set(scoreList.map((s) => s.sha256).filter(Boolean));
    const orphaned = { tabs: [], sync: [] };
    const resolveTab = (key) => (scores.has(key) ? key : folderToKey.get(key) ?? hashToKey.get(key));
    for (const key of Object.keys(doc?.tabs || {})) if (!resolveTab(key) || !scores.has(resolveTab(key))) orphaned.tabs.push(key);
    const wantDefault = doc?.defaultTab ? resolveTab(doc.defaultTab) : null;
    const defaultTab = wantDefault && scores.has(wantDefault) ? scores.get(wantDefault).sha256 : (scoreList[0]?.sha256 ?? null);
    if (doc?.defaultTab && !(wantDefault && scores.has(wantDefault))) problems.push({ code: 'default-tab-unknown', sha256: doc.defaultTab });

    // ---- recordings: song.json first (the user's picks), then each pack; grouped by shared source
    const cands = [];
    const dsrc = [];
    for (const rec of doc?.recordings || []) {
        if (!isObj(rec) || typeof rec.id !== 'string') continue;
        const sources = (Array.isArray(rec.sources) ? rec.sources : []).map((s) => ({ ...s, key: sourceKey(s, {}) })).filter((s) => s.key);
        cands.push({ origin: { kind: 'song.json', id: rec.id }, id: rec.id, rec, sources, syncs: [] });
    }
    const fromSongJson = new Map(cands.map((c) => [c.id, c]));
    const packSideSyncs = [];   // song.json sync entries for a recording id that only a pack has (a mapping edited for a pack's recording)
    const stemSideSyncs = [];   // song.json sync entries for no song.json or pack recording: a stem group's (`sg-<folder>`), else orphaned
    for (const e of doc?.sync || []) {
        if (!isObj(e)) continue;
        const c = fromSongJson.get(e.recording);
        const data = syncData[e.file];
        const where = { kind: 'song.json', file: e.file };
        if (!data || data.error) { problems.push({ code: 'sync-file-unreadable', file: e.file, detail: data?.error || 'missing' }); continue; }
        if (data.recording !== undefined && data.recording !== e.recording) problems.push({ code: 'sync-recording-mismatch', file: e.file });
        if (!c) { packSideSyncs.push({ e, data, where }); continue; }   // a recording only a pack holds is looked for once the packs are read
        c.syncs.push({ score: hashToKey.get(e.score) ?? e.score, data, origin: where });
    }
    // mappings of the tab folders: attached to the folder's score; read whether or not song.json names them
    const tabSyncs = [];
    for (const t of parts.tabFolders || []) {
        const scoreSha = t.score ? scoreHashes[t.score] || null : null;
        for (const file of t.sync || []) {
            const data = tabSyncData[file];
            if (!data || data.error) { problems.push({ code: 'sync-file-unreadable', file, detail: data?.error || 'missing' }); continue; }
            const recorded = [data.scoreSha256, data.score].find((v) => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v))?.toLowerCase() ?? null;
            const recording = typeof data.recording === 'string' ? data.recording : baseName(file).replace(/\.json$/i, '');
            tabSyncs.push({ recording, file, dir: t.dir, scoreSha, recorded, data });
        }
    }
    for (const p of readPacks) {
        if (!p.summary) continue;
        const sha = (id) => scoreIdToSha.get(`${p.rel}\n${id}`);
        for (const rec of flattenStemLayer(p.summary.recordings || [])) {
            const sources = (rec.sources || []).map((s) => ({ ...s, key: sourceKey(s, { pack: p.rel, scoreSha: (id) => sha(id ?? p.summary.scores[0]?.id) }) })).filter((s) => s.key);
            const syncs = [];
            for (const [packScoreId, data] of Object.entries(rec.sync || {})) {
                const err = checkSyncData(data);
                const s = sha(packScoreId);
                if (err || !s) { problems.push({ code: 'sync-file-unreadable', pack: p.rel, detail: err || `unknown score ${packScoreId}` }); continue; }
                syncs.push({ score: s, data, origin: { kind: 'pack', pack: p.rel, recording: rec.id } });
            }
            cands.push({ origin: { kind: 'pack', pack: p.rel, id: rec.id }, id: rec.id, rec, sources, syncs });
        }
    }
    // a song-level mapping of a pack's recording is the person's own edit: it comes before the pack's own, as a tab folder's does
    for (const { e, data, where } of packSideSyncs) {
        const c = cands.find((x) => x.id === e.recording && x.origin.kind === 'pack');
        if (!c) { stemSideSyncs.push({ e, data, where }); continue; }   // a stem group's own mapping, or an orphan: decided once the stem groups are read
        const score = hashToKey.get(e.score) ?? e.score;
        c.syncs = c.syncs.filter((x) => x.score !== score);   // an edit of the pack's own mapping replaces it for that score; the pack is never written
        c.syncs.unshift({ score, data, origin: where });
    }
    // a tab folder's mapping comes first: it is the user's own, and the first of several that disagree stays on the recording
    for (const t of tabSyncs) {
        const c = cands.find((x) => x.id === t.recording);
        const origin = { kind: 'tab-folder', dir: t.dir, file: t.file };
        if (!c) { orphaned.sync.push({ ...origin, recording: t.recording, score: t.scoreSha, reason: 'unknown-recording' }); continue; }
        if (!t.scoreSha) { orphaned.sync.push({ ...origin, recording: t.recording, score: null, reason: 'score-hash-pending' }); continue; }
        const stale = !!t.recorded && t.recorded !== t.scoreSha;
        if (stale) { scores.get(t.scoreSha).mappingStale = true; origin.stale = true; origin.recordedScore = t.recorded; }
        c.syncs.unshift({ score: t.scoreSha, data: t.data, origin });
    }
    // group by shared source key (union-find over candidate indexes)
    const parent = cands.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const owner = new Map();
    cands.forEach((c, i) => { for (const s of c.sources) { if (owner.has(s.key)) parent[find(i)] = find(owner.get(s.key)); else owner.set(s.key, i); } });
    const groups = new Map();
    cands.forEach((c, i) => { const r = find(i); (groups.get(r) || groups.set(r, []).get(r)).push(c); });

    const usedIds = new Set();
    const uniqueId = (id) => { let out = id, n = 2; while (usedIds.has(out)) out = `${id}-${n++}`; usedIds.add(out); return out; };
    const recordings = [];
    const audioInUse = new Set();
    const missing = [];
    // an audio file a pack holds (known by its hash) lives inside the pack: it is not a file the folder has to hold
    const inPack = new Set(cands.filter((c) => c.origin.kind === 'pack').flatMap((c) => c.sources.map((s) => s.key)));
    for (const group of groups.values()) {
        const lead = group.find((c) => c.origin.kind === 'song.json') || group[0];
        const sources = [];
        for (const c of group) for (const s of c.sources) if (!sources.some((x) => x.key === s.key)) sources.push(s);
        for (const s of sources) {
            if (s.type !== 'file' || s.key.startsWith('pf:')) continue;
            if (!s.path) continue;
            audioInUse.add(s.path);
            if (inPack.has(s.key)) continue;
            const f = fileByRel.get(s.path);
            if (!f) missing.push({ recording: lead.id, path: s.path });
            else if (s.size !== undefined && s.size !== f.size) problems.push({ code: 'audio-size-differs', path: s.path });
        }
        const pick = (field) => group.map((c) => c.rec[field]).find((v) => v !== undefined && v !== null && v !== '');
        const view = {
            id: uniqueId(lead.id), key: group.flatMap((c) => c.sources.map((s) => s.key))[0] ?? `rec:${lead.id}`,
            role: pick('role') ?? null, label: pick('label') ?? null, sources,
            origins: group.map((c) => c.origin),
            syncFrom: lead.rec.syncFrom, syncOffsetMs: lead.rec.syncOffsetMs, stems: group.map((c) => c.rec.stems).find(Boolean),
            ...(lead.rec.stemOf ? { stemOf: lead.rec.stemOf } : {}),
            alternateSyncOf: null, syncs: [],
        };
        // extra fields of the song.json entry (anything the app does not read) travel on the view unchanged
        if (lead.origin.kind === 'song.json') view.extra = Object.fromEntries(Object.entries(lead.rec).filter(([k]) => !['id', 'role', 'label', 'sources', 'stems', 'syncFrom', 'syncOffsetMs'].includes(k)));
        // sync: per score, the distinct contents in priority order; the first stays here, each further one becomes its own recording
        const perScore = new Map();
        for (const c of group) for (const sy of c.syncs) {
            if (!known.has(sy.score)) { orphaned.sync.push({ ...sy.origin, recording: view.id, score: sy.score, reason: 'unknown-score' }); continue; }
            const variants = perScore.get(sy.score) || perScore.set(sy.score, []).get(sy.score);
            const k = canon(sy.data);
            const hit = variants.find((v) => v.canon === k);
            if (hit) hit.origins.push(sy.origin); else variants.push({ canon: k, score: sy.score, data: sy.data, origins: [sy.origin] });
        }
        const extra = [];
        for (const variants of perScore.values()) variants.forEach((v, i) => {
            const entry = { score: v.score, anchorType: v.data.anchorType, points: v.data.points.length, data: v.data, origins: v.origins };
            if (v.origins.some((o) => o.stale)) entry.stale = true;
            if (i === 0) view.syncs.push(entry); else (extra[i - 1] ||= []).push(entry);
        });
        recordings.push(view);
        extra.forEach((syncs, i) => recordings.push({ ...view, id: uniqueId(`${view.id}-${i + 2}`), alternateSyncOf: view.id, syncs, origins: view.origins }));
    }

    // ---- stem groups: one recording each, from stems.json (not grouped with other recordings: they share no source by construction)
    const stemUnmappedAudio = [];
    const stemIds = new Set();
    for (const g of parts.stemGroups || []) {
        const sd = stemsData[g.dir];
        if (!sd || sd.error || !sd.doc) { problems.push({ code: 'stems-json-unreadable', dir: g.dir, detail: sd?.error || sd?.problems || 'missing' }); continue; }
        if (sd.readOnly) problems.push({ code: 'stems-json-newer-version', dir: g.dir });
        for (const p of sd.problems || []) if (p !== 'newer-version') problems.push({ code: 'stems-json', dir: g.dir, detail: p });
        const listed = new Set();
        const stems = [], gsources = [];
        for (const e of sd.doc.stems || []) {
            if (!isObj(e) || typeof e.file !== 'string' || !e.file || e.file.includes('/')) continue;   // reported by the parse; kept in the file, not played
            const rel = `${g.dir}/${e.file}`;
            listed.add(rel);
            const src = { type: 'file', path: rel, ...(e.size !== undefined ? { size: e.size } : {}), ...(e.sha256 ? { sha256: e.sha256 } : {}) };
            src.key = e.sha256 ? `a:${e.sha256}` : `f:${rel}`;
            gsources.push(src);
            stems.push({ id: `${g.dir}/${e.file}`, label: e.name ?? e.file.replace(/\.[^.]+$/, ''), sources: [{ ...src }], stem: { ...(e.instrument ? { instrument: e.instrument } : {}) }, file: e.file });
            audioInUse.add(rel);
            const f = fileByRel.get(rel);
            if (!f) missing.push({ recording: null, path: rel, stemGroup: g.dir });
            else if (e.size !== undefined && e.size !== f.size) problems.push({ code: 'audio-size-differs', path: rel });
        }
        if (!stems.length) { problems.push({ code: 'stem-group-empty', dir: g.dir }); continue; }
        let id = stemGroupId(g.dir);
        for (let n = 2; usedIds.has(id); n++) id = `${id}-${n}`;
        usedIds.add(id); stemIds.add(id);
        for (const m of missing) if (m.stemGroup === g.dir && m.recording === null) m.recording = id;
        const mix = typeof sd.doc.mix === 'string' ? sd.doc.mix : null;
        if (mix && !recordings.some((r) => r.id === mix)) problems.push({ code: 'stems-mix-unknown', dir: g.dir, mix });
        recordings.push({
            id, key: `sg:${g.dir}`, role: 'stem', label: g.dir, sources: gsources, origins: [{ kind: 'stems-folder', dir: g.dir, file: g.stemsJson }],
            syncFrom: undefined, syncOffsetMs: undefined, stems, stemGroup: { dir: g.dir, mix, stems: stems.map((x) => ({ file: x.file, path: `${g.dir}/${x.file}`, name: x.label, instrument: x.stem.instrument ?? null })) },
            alternateSyncOf: null, syncs: [],
        });
        for (const rel of g.audio) if (!listed.has(rel)) stemUnmappedAudio.push(rel);
    }
    // a stem group's mappings are song-level sync files named in song.json under the group's id (the folder holds only audio and stems.json)
    for (const { e, data, where } of stemSideSyncs) {
        const rec = stemIds.has(e.recording) ? recordings.find((r) => r.id === e.recording) : null;
        if (!rec) { orphaned.sync.push({ ...where, recording: e.recording, score: e.score, reason: 'unknown-recording' }); continue; }
        const score = hashToKey.get(e.score) ?? e.score;
        if (!known.has(score)) { orphaned.sync.push({ ...where, recording: rec.id, score, reason: 'unknown-score' }); continue; }
        if (rec.syncs.some((s) => s.score === score)) { orphaned.sync.push({ ...where, recording: rec.id, score, reason: 'duplicate' }); continue; }
        rec.syncs.push({ score, anchorType: data.anchorType, points: data.points.length, data, origins: [where] });
    }

    // ---- removed hides what packs provide; matches a score hash, a recording id or a source key
    const removedSet = new Set(doc?.removed || []);
    const hidden = { scores: [], recordings: [] };
    const shownScores = scoreList.filter((s) => { const gone = s.sha256 && (removedSet.has(s.sha256) || (s.hash && removedSet.has(s.hash))); if (gone) hidden.scores.push(s.sha256); return !gone; });
    const shownRecordings = recordings.filter((r) => { const gone = removedSet.has(r.id) || r.sources.some((s) => removedSet.has(s.key)) || (r.alternateSyncOf && removedSet.has(r.alternateSyncOf)); if (gone) hidden.recordings.push(r.id); return !gone; });

    // ---- a pack that opens with its stems, or with a complete-stem mix (SPEC section 8): while song.json picks nothing, they are the default
    let stemDefault = null;
    for (const p of readPacks) {
        const recs = flattenStemLayer(p.summary?.recordings || []);
        const hasFile = (r) => (r?.sources || []).some((s) => s.type === 'file' && s.path);
        const isStem = (r) => r.role === 'stem' && hasFile(r);
        const allStems = recs.filter(isStem);
        const first = recs[0];
        const opensWithStems = allStems.length >= 2 && allStems.includes(first);
        const completeMix = !opensWithStems && first?.role === 'original' && first?.stemsComplete === true && hasFile(first);
        const members = opensWithStems ? allStems : completeMix ? allStems.filter((m) => m.stemOf === first.id) : [];
        if (members.length < 2) continue;
        const viewOfPack = (id) => shownRecordings.find((r) => !r.alternateSyncOf && r.origins.some((o) => o.kind === 'pack' && o.pack === p.rel && o.id === id));
        const parts = members.map((m) => {
            const view = viewOfPack(m.id);
            const mapped = view ? (view.syncs.length > 0 || Boolean(m.stemOf && viewOfPack(m.stemOf)?.syncs.length > 0)) : false;
            return view ? { id: view.id, label: m.label || view.label || m.id, instrument: m.stem?.instrument ?? null, mapped } : null;
        }).filter(Boolean);
        if (parts.length < 2) continue;
        const lead = parts.find((x) => x.mapped) || parts[0];
        const backing = recs.find((r) => r.role === 'backing');   // the pack's own: what plays in Backing when the set has no part to leave out
        stemDefault = { lead: lead.id, backing: backing ? viewOfPack(backing.id)?.id ?? null : null, parts: [lead, ...parts.filter((x) => x !== lead)].map(({ mapped: _m, ...x }) => x) };
        break;
    }

    // ---- selected maps to view ids as given; an unknown one is reported, never rewritten
    const selected = {};
    for (const [role, id] of Object.entries(doc?.selected || {})) {
        if (shownRecordings.some((r) => r.id === id)) selected[role] = id;
        else problems.push({ code: 'selected-unknown-recording', role, id });
    }

    // ---- files that are not mapped
    const ignored = new Set(doc?.ignored || []);
    const namedSync = new Set((doc?.sync || []).map((e) => e?.file));
    const unmapped = { audio: [...parts.audio.filter((rel) => !audioInUse.has(rel) && !ignored.has(rel)), ...stemUnmappedAudio.filter((rel) => !ignored.has(rel))], other: parts.other.filter((rel) => !ignored.has(rel)) };
    const unnamedSync = parts.sync.filter((rel) => !namedSync.has(rel));
    // A song.json that carries song facts (a title, artist or album) describes a song that exists without a file yet (a metadata-only song): usable, not flagged.
    const hasFacts = ['title', 'artist', 'album'].some((k) => typeof over[k] === 'string' && over[k].trim());
    const sanity = !shownScores.length && !shownRecordings.length && !(kind === 'book' && (parts.pdfs || []).length) && !hasFacts;
    if (sanity) problems.push({ code: 'nothing-usable' });

    return {
        path, kind, ...(kind === 'book' ? { pdfs: [...(parts.pdfs || [])].sort(), hasBookJson: !!bookDoc, bookInfo: bookInfoOf(parts.pdfs || [], bookDoc, segs) } : {}), ...identity, hasSongJson: !!doc, pinned: doc?.pinned === true,
        scores: shownScores, defaultTab, recordings: shownRecordings, selected, ...(stemDefault ? { stemDefault } : {}), ...(synthMidi ? { synthMidi } : {}),
        packIds: [...new Set(readPacks.map((p) => p.summary?.id).filter(Boolean))],
        unmapped, unnamedSync, missing, orphaned, hidden, ignored: [...ignored], problems,
    };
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

// ---- loading: reads what the view needs through the store and an injected pack reader ----------------------------------------

const hashKey = (e) => `${e.path}\u0000${e.size}\u0000${e.version}`;

/**
 * Reads what the merge needs of one reconciled folder: song.json, each pack's summary, the sync files, stems.json of the stem groups and the
 * book a slice belongs to. This is all of the reading in `loadSongView`; `buildViewFromInputs` is the rest. The native library read
 * (build/tauri/library-read, gather.rs) produces the same object, and tests/libraryReadParity.test.mjs compares the two.
 * @param store
 * @param root      one entry of `reconcile(...).roots`
 * @param deps.readPack  async (store, { path, size, version, rel }) -> pack summary (see songFolderPackReader.js); injected
 * @param deps.bookRoot  the reconcile root of the parent book, when `root.parentBook` is set (to find the PDF)
 * @param deps.albumBookRoots  the reconcile roots of the books of the song's album
 * @param deps.hashFile  async (path, entry) -> sha256, used only for a book's PDF candidates, once each (`deps.hashes` caches by path+size+version)
 * @returns { songJson, packs, syncData, tabSyncData, stemsData, bookDoc, book, albumBooks }
 */
export async function gatherSongInputs(store, root, { readPack, bookRoot = null, albumBookRoots = [], hashFile = null, hashes = {} } = {}) {
    const songJson = root.parts.songJson ? await readSongJson(store, root.path) : null;
    const packs = [];
    for (const rel of root.parts.mpak) {
        const f = root.files.find((x) => x.rel === rel);
        try { packs.push({ rel, summary: await readPack(store, { path: f.path, size: f.size, version: f.version, rel }) }); } catch (e) { packs.push({ rel, summary: null, error: e.message }); }
    }
    const syncData = {};
    for (const e of songJson?.doc?.sync || []) {
        if (!isObj(e) || typeof e.file !== 'string' || syncData[e.file] || !root.files.some((f) => f.rel === e.file)) continue;
        try {
            const bytes = await readIfExists(store, `${root.path}/${e.file}`);
            const data = bytes ? JSON.parse(textDecoder.decode(bytes)) : null;
            const err = data ? checkSyncData(data) : 'missing';
            syncData[e.file] = err ? { error: err } : data;
        } catch (err) { syncData[e.file] = { error: err.message }; }
    }
    const tabSyncData = {};
    for (const t of root.parts.tabFolders || []) for (const file of t.sync || []) {
        try {
            const bytes = await readIfExists(store, `${root.path}/${file}`);
            const data = bytes ? JSON.parse(textDecoder.decode(bytes)) : null;
            const err = data ? checkSyncData(data) : 'missing';
            tabSyncData[file] = err ? { error: err } : data;
        } catch (err) { tabSyncData[file] = { error: err.message }; }
    }
    const stemsData = {};
    for (const g of root.parts.stemGroups || []) {
        if (!g.stemsJson) continue;
        try {
            const stored = await readStemsJson(store, `${root.path}/${g.dir}`);
            stemsData[g.dir] = stored ? { doc: stored.doc, problems: stored.problems, readOnly: stored.readOnly } : { error: 'missing' };
            if (stored && !stored.doc) stemsData[g.dir] = { error: stored.problems.join(',') };
        } catch (err) { stemsData[g.dir] = { error: err.message }; }
    }
    let bookDoc = null;
    if (root.kind === 'book' && root.parts.bookJson) bookDoc = (await readBookJson(store, root.path))?.doc ?? null;
    const readBook = async (br) => {
        const stored = br.parts.bookJson ? await readBookJson(store, br.path) : null;
        const pdfs = [];
        const wanted = new Set(Object.keys(stored?.doc?.pdfs || {}));
        for (const rel of (br.parts.pdfs ?? br.parts.scores.filter((r) => fileExt(r) === 'pdf'))) {
            const f = br.files.find((x) => x.rel === rel);
            let sha = hashes[hashKey(f)] || null;
            if (!sha && hashFile && wanted.size) { sha = await hashFile(f.path, f); hashes[hashKey(f)] = sha; }
            pdfs.push({ rel, sha256: sha });
        }
        return { path: br.path, doc: stored?.doc ?? null, pdfs };
    };
    const book = root.parentBook && bookRoot ? await readBook(bookRoot) : null;
    // the album's books are read only when song.json names a page range a score of the folder does not hold
    const ownKeys = new Set(Object.values(root.scoreHashes || {}));
    const wantsBook = !root.parentBook && root.kind !== 'book' && Object.entries(songJson?.doc?.tabs || {}).some(([k, e]) => isObj(e) && (typeof e.book === 'string' || e.startPage != null) && !ownKeys.has(k));
    const albumBooks = wantsBook ? await Promise.all(albumBookRoots.map(readBook)) : [];
    return { songJson, packs, syncData, tabSyncData, stemsData, bookDoc, book, albumBooks };
}

/** The song view of a reconciled folder from what `gatherSongInputs` read (or the native read gave). Pure. */
export function buildViewFromInputs(root, { songJson, packs, syncData, tabSyncData, stemsData, bookDoc, book, albumBooks }) {
    return buildSongView({
        path: root.path, files: root.files, parts: root.parts, songJson, packs, syncData, tabSyncData, stemsData, scoreHashes: root.scoreHashes || {}, book, kind: root.kind === 'book' ? 'book' : 'song', bookDoc, albumBooks,
    });
}

/** What a song's view depends on beyond its own folder: the fingerprints of its book and of its album's books, or null when it has none. */
export function bookPrintOf(bookRoot = null, albumBookRoots = []) {
    return [bookRoot?.fingerprint ?? '', ...albumBookRoots.map((b) => b.fingerprint)].join('|') || null;
}

/**
 * Reads one reconciled folder into a song view.
 * @param deps.cache     optional Map path -> { fingerprint, view }: an unchanged folder is returned without a read
 * @param deps.inputs    the folder's inputs when they were already read (the native read): used instead of reading through the store
 * (the other parameters are those of `gatherSongInputs`)
 */
export async function loadSongView(store, root, { readPack, cache = null, bookRoot = null, albumBookRoots = [], hashFile = null, hashes = {}, inputs = null } = {}) {
    const bookPrint = bookPrintOf(bookRoot, albumBookRoots);
    const cached = cache?.get(root.path);
    if (cached && cached.fingerprint === root.fingerprint && cached.book === bookPrint) return { view: cached.view, fromCache: true };
    const read = inputs || await gatherSongInputs(store, root, { readPack, bookRoot, albumBookRoots, hashFile, hashes });
    const view = buildViewFromInputs(root, read);
    cache?.set(root.path, { fingerprint: root.fingerprint, book: bookPrint, view });
    return { view, fromCache: false, inputs: inputs ? null : read };
}
