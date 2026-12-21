// storage/songFolderAdd.js
// Adds music to the folder library: a song folder `Artist/Album/Song/` (custom music: `Custom Music/[<folder>/]<Song>`), its scores as files by their name, a `.mpak`
// copied as it is (read in place), and its facts and tab details in song.json. The shape is the one the conversion writes (song.json carries no title, artist or album:
// the path does). Decided 2026-11-25:
//   - a song that is already there (same artist, album and title, compared as folder names) gets the score in its folder; the same bytes (sha256) are not added twice
//   - a .mpak is kept as it is (one file), never unpacked
//   - a song with no tab yet (an album added from MusicBrainz) is a folder with only song.json
// Every file is written create-only (ifVersion null) and read back (size); song.json goes through updateSongJson (merged with a change made meanwhile). Nothing is ever
// replaced or deleted. Pure with respect to the app: works on any store of contract.js, so the tests use memoryStore.
import { ConflictError } from './contract.js';
import { cleanLayoutName, uniqueName, foldName, RESERVED_TOP_LEVEL, RESERVED_IN_SONG } from './layoutNames.js';
import { updateSongJson, putSongIndex } from './songJson.js';
import { bytesSource, openMpak, sha256 } from '../mpak/core/index.js';
import { isTextTabRel, textTabId } from './songFolderMerge.js';
import { tabProvenance } from '../provenance.js';
import { cleanVideoLinks } from '../videoLinks.js';

export const CUSTOM_MUSIC = 'Custom Music';
const text = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const isPlaceholderAlbum = (a) => !a || /^(unknown album|singles \/ other)$/i.test(a);
const toBytes = (d) => (d instanceof Uint8Array ? d : new Uint8Array(d));

const pickObj = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));
async function packSummaryOfBytes(bytes) {
    try {
        const opened = await openMpak(bytesSource(bytes));
        const m = opened.manifest;
        if (!m || typeof m !== 'object') return null;
        const warnings = [...(opened.warnings || [])];
        const scores = (Array.isArray(m.scores) ? m.scores : []).filter((t) => t && typeof t === 'object').map((t) => ({
            ...pickObj(t, ['id', 'sha256', 'format', 'path', 'externalPath', 'size', 'label', 'startPage', 'endPage']),
            alternates: (Array.isArray(t.alternates) ? t.alternates : []).filter((a) => a && typeof a === 'object').map((a) => pickObj(a, ['id', 'sha256', 'format'])),
        }));
        const recordings = [];
        const flat = [];
        for (const r of Array.isArray(m.recordings) ? m.recordings : []) {
            if (!r || typeof r !== 'object') continue;
            if (Array.isArray(r.stems) && r.stems.length) {
                const { stems, ...parent } = r;
                flat.push(parent, ...stems.map((s) => (s && typeof s === 'object' ? { ...s, role: 'stem', stemOf: r.id } : s)));
            } else flat.push(r);
        }
        for (const r of flat) {
            if (!r || typeof r !== 'object') continue;
            const sync = {};
            if (r.sync && typeof r.sync === 'object') {
                for (const [scoreId, syncPath] of Object.entries(r.sync)) {
                    try {
                        const raw = await opened.file(syncPath);
                        const doc = JSON.parse(new TextDecoder().decode(raw));
                        if (doc && typeof doc === 'object') sync[scoreId] = doc;
                    } catch (err) { warnings.push(`${syncPath}: ${err?.message || err}`); }
                }
            }
            recordings.push({ ...pickObj(r, ['id', 'role', 'label', 'stems', 'stem', 'stemOf', 'stemsComplete', 'syncFrom', 'syncOffsetMs']), sources: Array.isArray(r.sources) ? r.sources : [], sync });
        }
        const summary = { id: m.id ?? null };
        for (const k of ['title', 'artist']) if (m.song?.[k] !== undefined) summary[k] = m.song[k];
        summary.scores = scores;
        summary.recordings = recordings;
        summary.warnings = warnings;
        return summary;
    } catch { return null; }
}

/**
 * The folder a song goes to, reusing the spelling of a folder that is already there (folded: case and Unicode form). `known` is the song folder paths the library has.
 * Returns { path, existing } where `existing` says the song folder itself is already there.
 */
export function songFolderFor(meta, known = []) {
    const paths = [...known];
    const levelName = (parentSegs, raw, fallback) => {
        let name = cleanLayoutName(text(raw), { kind: 'folder', fallback });
        if (!parentSegs.length && RESERVED_TOP_LEVEL.includes(foldName(name))) name = `${name}_`;
        const depth = parentSegs.length;
        const want = foldName(name);
        for (const p of paths) {
            const segs = p.split('/');
            if (segs.length <= depth) continue;
            if (parentSegs.every((s, i) => foldName(segs[i]) === foldName(s)) && foldName(segs[depth]) === want) return segs[depth];
        }
        return name;
    };
    let segs;
    if (meta.isCustom) {
        segs = [CUSTOM_MUSIC];
        const folder = text(meta.folderPath);
        if (folder && foldName(folder) !== foldName(CUSTOM_MUSIC)) segs.push(levelName(segs, folder, 'Folder'));
    } else {
        segs = [levelName([], meta.artist, 'Unknown Artist')];
        segs.push(levelName(segs, isPlaceholderAlbum(text(meta.album)) ? 'Unknown Album' : meta.album, 'Unknown Album'));
    }
    let title = cleanLayoutName(text(meta.title), { kind: 'folder', fallback: 'Untitled' });
    if (RESERVED_IN_SONG.includes(foldName(title))) title = `${title}_`;
    const taken = (path) => paths.some((p) => foldName(p) === foldName(path));
    // `newFolder`: a track whose title the album has twice, not in the library yet: it never joins the folder of the other
    let name = levelName(segs, title, 'Untitled');
    for (let n = 2; meta.newFolder && taken([...segs, name].join('/')); n++) name = levelName(segs, `${title} (${n})`, 'Untitled');
    segs.push(name);
    const path = segs.join('/');
    return { path, existing: taken(path) };
}

/** The facts song.json keeps for a song (the path has its names): year, track number, MusicBrainz ids, and the tuning and string count of a custom song. Only the ones given. */
export function songFacts(meta) {
    const out = {};
    if (meta.newFolder && text(meta.title)) out.title = text(meta.title);   // the folder may be "Title (2)"
    const year = Number(meta.year);
    if (Number.isInteger(year) && year > 0) out.year = year;
    const track = Number(meta.trackNumber);
    if (Number.isInteger(track) && track > 0) out.trackNumber = track;
    const length = Number(meta.length);
    if (Number.isInteger(length) && length > 0) out.length = length;   // seconds
    const disc = Number(meta.mediumNumber ?? meta.disc);
    if (Number.isInteger(disc) && disc > 1) out.disc = disc;   // disc 1 is the default and is not written
    if (text(meta.tuning)) out.tuning = text(meta.tuning);
    if (Number.isInteger(meta.stringCount) && meta.stringCount > 0) out.stringCount = meta.stringCount;
    const mb = {};
    if (text(meta.recordingMbid)) mb.recording = text(meta.recordingMbid);
    if (text(meta.artistMbid)) mb.artist = text(meta.artistMbid);
    if (text(meta.albumMbid)) mb.releaseGroup = text(meta.albumMbid);
    if (Object.keys(mb).length) out.ids = { musicbrainz: mb };
    return out;
}

/** The details song.json keeps for a tab, keyed by its sha256: label, tuning, string count, embedded audio, where it came from. Only the ones given. */
function tabDetails(s) {
    const out = {};
    for (const k of ['label', 'tuning', 'sourceUrl', 'sourceWebsite']) if (text(s[k])) out[k] = text(s[k]);
    if (Number.isInteger(s.stringCount) && s.stringCount > 0) out.stringCount = s.stringCount;
    if (s.hasEmbeddedAudio === true) out.hasEmbeddedAudio = true;
    const videoLinks = cleanVideoLinks(s.videoLinks);   // links that came with the tab; they open in the browser and are not recordings
    if (videoLinks.length) out.videoLinks = videoLinks;
    // where it came from (MusicPackSpec 6.5): the caller's own, else downloaded when it carries a source and supplied when not
    const provenance = tabProvenance(s);
    if (provenance) out.provenance = provenance;
    return out;
}

/**
 * Adds to a song folder.
 * @param store   the library's store (contract.js)
 * @param req.path    the song folder to add to (a song already in the library), instead of finding it from `song`
 * @param req.song    { title, artist, album, isCustom?, folderPath?, year?, trackNumber?, recordingMbid?, artistMbid?, albumMbid? }
 * @param req.scores  [{ name, data, label?, tuning?, stringCount?, sourceUrl?, sourceWebsite?, videoLinks?, provenance? }]  score files (any SCORE_EXTENSIONS)
 * @param req.pack    { name, data, scoreHashes?: [sha256] } a .mpak, kept as it is; `scoreHashes` (its scores) make a second add of the same pack, or of a score it holds, a no-op
 * @param req.known   the song folder paths the library has (to reuse a folder's spelling and find the song)
 * @param req.have    sha256 values of the scores the song already has (loose or in a pack), when the caller knows them; otherwise the folder's loose files are hashed
 * @param req.makeDefault  what is added becomes the song's default tab: a new pack's first score, else the first new score (default true)
 * @param req.recordings   song.json recording entries to add (by id, an existing id is left as it is)
 * @param req.select       { original?: id, backing?: id, solo?: id } picks for roles that have none yet
 * @param req.extras       [{ name, data }] files written beside the scores with no tab entry (a text or PDF tab's synth MIDI)
 * @returns { ok: true, path, created, added: [{ sha256, file }], skipped: [{ sha256, file, reason }], pack: { file, added } | null, defaultTab }
 *        | { ok: false, reason, path, added, skipped }
 */
export async function addToSongFolder(store, { song = {}, path: into = null, scores = [], pack = null, known = [], have = null, makeDefault = true, recordings = [], select = null, extras = [] }) {
    // `path`: the song folder itself (a song the library already lists); otherwise the folder is found or made from `song`
    const { path, existing } = into ? { path: into, existing: true } : songFolderFor(song, known);
    const prefix = `${path}/`;
    const listing = await store.list(prefix);
    const top = listing.filter((e) => !e.path.slice(prefix.length).includes('/'));
    const taken = new Set(top.map((e) => foldName(e.path.slice(prefix.length))));
    for (const r of RESERVED_IN_SONG) taken.add(r);
    const created = !existing && !listing.length;

    // the scores the song holds already, by sha256
    const held = new Set(have || []);
    if (!have) {
        for (const e of top) {
            const name = e.path.slice(prefix.length);
            if (/\.(json|mpak)$/i.test(name)) continue;
            try { held.add(await sha256(toBytes(await store.read(e.path)))); } catch { /* unreadable: not a match */ }
        }
    }

    const added = [], skipped = [], scoreBytesHashes = [], indexScores = [];
    let packOut = null, indexPack = null;
    const writeNew = async (name, bytes, fallback) => {
        const file = uniqueName(cleanLayoutName(name, { kind: 'file', fallback }), taken, { kind: 'file' });
        taken.add(foldName(file));
        await store.write(`${prefix}${file}`, bytes, { ifVersion: null });
        const back = await store.stat(`${prefix}${file}`);
        if (!back || (back.size != null && back.size !== bytes.byteLength)) throw new Error(`${file} could not be checked after it was written`);
        return file;
    };
    const fail = (err) => ({ ok: false, reason: err instanceof ConflictError ? 'conflict' : (err?.message || 'error'), path, added, skipped });

    try {
        if (pack) {
            const bytes = toBytes(pack.data);
            const hashes = Array.isArray(pack.scoreHashes) ? pack.scoreHashes : [];
            const packHash = await sha256(bytes);
            const samePack = await (async () => {
                for (const e of top) {
                    if (!/\.mpak$/i.test(e.path) || (e.size != null && e.size !== bytes.byteLength)) continue;
                    try { if (await sha256(toBytes(await store.read(e.path))) === packHash) return e.path.slice(prefix.length); } catch { /* not it */ }
                }
                return null;
            })();
            if (samePack || (hashes.length && hashes.every((h) => held.has(h)))) packOut = { file: samePack, added: false };
            else {
                const file = await writeNew(pack.name || `${text(song.title) || 'Song'}.mpak`, bytes, 'Song.mpak');
                packOut = { file, added: true };
                const summary = pack.summary || await packSummaryOfBytes(bytes);
                if (summary) indexPack = { file, size: bytes.byteLength, summary };
                for (const h of hashes) held.add(h);
            }
        }
        // extras: files kept beside the scores with no tab entry (a MIDI file that is a text or PDF tab's synth); the same bytes already there are not written again
        for (const x of extras) {
            const bytes = toBytes(x.data);
            if (!bytes.byteLength) continue;
            const hash = await sha256(bytes);
            let there = false;
            for (const e of top) {
                if (e.size != null && e.size !== bytes.byteLength) continue;
                try { if (await sha256(toBytes(await store.read(e.path))) === hash) { there = true; break; } } catch { /* not it */ }
            }
            if (!there) await writeNew(x.name, bytes, 'File');
        }
        for (const s of scores) {
            const bytes = toBytes(s.data);
            if (!bytes.byteLength) { skipped.push({ sha256: null, file: s.name, reason: 'empty-file' }); continue; }
            const hash = await sha256(bytes);
            scoreBytesHashes.push(hash);
            if (held.has(hash)) { skipped.push({ sha256: hash, file: s.name, reason: 'already-here' }); continue; }
            const file = await writeNew(s.name, bytes, 'Score');
            held.add(hash);
            indexScores.push({ file, size: bytes.byteLength, sha256: hash });
            // a loose text tab is known by its name (edited in place), every other score by its sha256
            added.push({ sha256: isTextTabRel(file) ? textTabId(file) : hash, file, details: tabDetails({ label: s.label || s.name, ...s }) });
        }
    } catch (err) { return fail(err); }

    const facts = songFacts(song);
    let defaultTab = null;
    try {
        const saved = await updateSongJson(store, path, (doc) => {
            doc.song = doc.song && typeof doc.song === 'object' ? doc.song : {};
            for (const [k, v] of Object.entries(facts)) {
                if (k === 'ids') {
                    const mine = doc.song.ids?.musicbrainz || {};
                    const merged = { ...v.musicbrainz, ...mine };   // what the folder already says wins
                    doc.song.ids = { ...(doc.song.ids || {}), musicbrainz: merged };
                } else if (doc.song[k] == null) doc.song[k] = v;
            }
            if (!Object.keys(doc.song).length) delete doc.song;
            // a tab that song.json hides in a pack (an earlier "Delete all tabs") shows again when it is added again
            const back = new Set([...added.map((a) => a.sha256), ...scoreBytesHashes, ...(Array.isArray(pack?.scoreHashes) ? pack.scoreHashes : [])]);
            if (Array.isArray(doc.removed)) doc.removed = doc.removed.filter((x) => !back.has(x));
            for (const a of added) if (!doc.tabs[a.sha256] && Object.keys(a.details).length) doc.tabs[a.sha256] = a.details;
            // the newest tab opens first: a new pack's own (it is the one its audio is mapped to), else the first new score
            const newest = (packOut?.added && pack.scoreHashes?.[0]) || added[0]?.sha256;
            if (makeDefault && newest) doc.defaultTab = newest;
            // recordings: song.json entries (a YouTube video), added when the id is new; `select` picks one for a role only when the role has no pick yet
            for (const r of recordings) if (r?.id && !doc.recordings.some((x) => x?.id === r.id)) doc.recordings.push(r);
            for (const [role, id] of Object.entries(select || {})) {
                if (!doc.recordings.some((x) => x?.id === id)) continue;
                doc.selected = doc.selected && typeof doc.selected === 'object' ? doc.selected : {};
                if (!doc.selected[role]) doc.selected[role] = id;
            }
            defaultTab = doc.defaultTab || null;
            putSongIndex(doc, { scores: indexScores, packs: indexPack ? [indexPack] : [] });
        });
        defaultTab = saved?.doc?.defaultTab ?? defaultTab;
    } catch (err) { return fail(err); }
    return { ok: true, path, created, added: added.map(({ sha256: h, file }) => ({ sha256: h, file })), skipped, pack: packOut, defaultTab };
}
