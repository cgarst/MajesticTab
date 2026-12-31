// storage/folderExport.js
// Export from the folder library, wiring step 6.
//
//   exportSongAsMpak(store, view)      "Export as .mpak": a spec-valid single pack built from the merged song view (the one place the merge is written out)
//   exportTreeAsMpaks(store, views, o) bulk export: one pack per song, handed to `sink` one at a time so the caller never holds them all
//
// Nothing is written into the library, and nothing is added to a pack that the spec does not have: the manifest is made of spec fields only (it is checked
// with the reference validator before it is returned), a sync file is rebuilt from the spec's own fields (version, recording, score, anchorType, updatedAt,
// points, revisionId, videoId), so the app-side `scoreSha256` and any other extra field of a mapping file is stripped. The app-side `stems.json`, `selected`,
// `pinned`, `defaultTab` and `removed` are not exported as fields; the default tab only decides which score is first. MusicPakSpec is not touched.
// `provenance` (src/provenance.js, MusicPackSpec 6.5) is carried on scores, recordings and stems; a tab's web address never is.
// What the merged view does not hold is not carried: a pack's beat files, instruments and tunings, `scoreTracks`, `origin`, embedded audio and alternate scores
// (each is reported in `warnings` when the view shows it was there). A book slice carries the whole parent PDF with its page range, because the spec cannot hold only the pages.
import {
    openMpak, buildMpak, zipParts, sha256, derivedPackId, validateManifest, validateSync, ANCHOR, isBarTimes,
} from '../mpak/core/index.js';
import { placeBarTimeSync } from './barTimeSyncs.js';
import { extractPlayedBarsFromFile } from '../urlImport/attachSync.js';
import { cleanProvenance } from '../provenance.js';
import { readSongRig, addToPack } from '../rig/rigFile.js';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SYNC_FIELDS = ['updatedAt', 'revisionId', 'videoId'];
const CHUNK = 1 << 20;
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

/** An id the spec accepts (1 to 64 of A-Z a-z 0-9 _ -), unique among `used`. */
function makeId(raw, used, fallback) {
    let id = String(raw ?? '').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 56) || fallback;
    let out = id, n = 2;
    while (used.has(out)) out = `${id}-${n++}`;
    used.add(out);
    return out;
}
const safeEntryName = (name) => String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^[. ]+/, '').slice(0, 120) || 'file';

/** A sync file in the spec's shape only. Anything the app added (scoreSha256, a 64-hex `score`, other keys) is left out. */
export function specSyncFile(data, { recording, score }) {
    const out = { version: 1, recording, score, anchorType: data.anchorType };
    for (const k of SYNC_FIELDS) if (data[k] !== undefined) out[k] = data[k];
    out.points = data.points;
    return out;
}

/**
 * Builds a pack from a song view.
 * @param store  the library store (songs are read by path)
 * @param view   a song view from loadSongView/folderLibrary.getSong (kind 'song')
 * @param o.now  Date.now() (for createdAt), o.generator { name, version }
 * Resolves { blob, filename, manifest, warnings: [{ code, ... }], counts: { scores, recordings, sync, audioFiles } }. Throws Error('nothing to export: ...') when no score could be read
 * (a pack needs at least one score).
 */
export async function exportSongAsMpak(store, view, { now = Date.now(), generator = { name: 'MajesticTab' }, readPlayedBars = extractPlayedBarsFromFile, rig = true } = {}) {
    if (!view || view.kind === 'book') throw new Error('nothing to export: a book is not a song');
    const warnings = [];
    const warn = (code, extra = {}) => warnings.push({ code, ...extra });
    const files = new Map();            // archive path -> bytes | { source, start, end }
    const usedArchive = new Set();
    const archivePath = (dir, name) => { let p = `${dir}/${safeEntryName(name)}`, n = 2; while (usedArchive.has(p.toLowerCase())) p = `${dir}/${n++}-${safeEntryName(name)}`; usedArchive.add(p.toLowerCase()); return p; };
    // Each file is read whole, once: from a library server a range read misses the copy kept on the device, or reads all of it again
    const reading = new Map();          // path -> its bytes, on the way or here
    const whole = (path) => {
        if (!reading.has(path)) {
            const bytes = store.read(path);
            bytes.catch(() => {});      // said by whoever waits for it
            reading.set(path, bytes);
        }
        return reading.get(path);
    };
    const packs = new Map();            // pack rel -> opened pack
    const openPack = async (rel) => {
        if (!packs.has(rel)) {
            const bytes = await whole(`${view.path}/${rel}`);
            const source = { size: bytes.length, read: async (start, end) => bytes.subarray(start, end) };
            packs.set(rel, { opened: await openMpak(source), source });
        }
        return packs.get(rel);
    };

    // ---- ask for every file at once, so one notice counts the whole download (the server store limits the requests)
    const there = new Set((await store.list(`${view.path}/`)).map((e) => e.path));
    const ahead = (rel) => {
        const path = `${view.path}/${rel}`;
        if (there.has(path)) whole(path);
        return there.has(path);
    };
    for (const sc of view.scores) {
        const src = sc.format in ANCHOR ? sc.sources[0] : null;
        if (src) ahead(src.kind === 'pack' ? src.pack : src.path);
    }
    for (const rec of view.recordings) {
        for (const src of [rec, ...(rec.stems || [])].flatMap((x) => x.sources || [])) {
            if (src.type !== 'file' || !src.path) continue;
            const keyed = packOfKey(src);
            if (keyed) ahead(keyed);
            else if (!ahead(src.path)) for (const o of rec.origins || []) if (o.kind === 'pack') ahead(o.pack);
        }
    }

    // ---- scores: the default tab first, each read from the first source that yields bytes with the right hash
    const scoreIds = new Set(), scoreIdBySha = new Map(), manifestScores = [];
    const ordered = [...view.scores].sort((a, b) => (b.sha256 === view.defaultTab) - (a.sha256 === view.defaultTab));
    for (const sc of ordered) {
        if (!(sc.format in ANCHOR)) { warn('score-format-unknown', { sha256: sc.sha256, format: sc.format }); continue; }
        if (sc.alternates?.length) warn('alternates-not-exported', { sha256: sc.sha256, count: sc.alternates.length });
        let bytes = null, usedSource = null;
        // a text tab's id is its name (`file:<name>`, edited in place): its bytes are checked against nothing, and the pack gets their real sha256
        const want = typeof sc.sha256 === 'string' && sc.sha256.startsWith('file:') ? null : sc.sha256;
        for (const src of sc.sources) {
            try {
                let got = null;
                if (src.kind === 'loose' || src.kind === 'tab-folder') got = await whole(`${view.path}/${src.path}`);
                else if (src.kind === 'pack') got = (await openPack(src.pack)).opened.scoreBytes(src.packScoreId);
                else if (src.kind === 'book' && src.pdf) got = await store.read(`${src.book}/${src.pdf}`);
                if (!got) continue;
                if (want && (await sha256(got)) !== want) { warn('score-hash-differs', { sha256: sc.sha256, source: src.path || src.pack }); continue; }
                bytes = got; usedSource = src; break;
            } catch (err) { warn('score-unreadable', { sha256: sc.sha256, source: src.path || src.pack, reason: err.message }); }
        }
        if (!bytes) { warn('score-skipped', { sha256: sc.sha256, reason: 'its file could not be read' }); continue; }
        const sha = want || await sha256(bytes);
        const id = makeId(manifestScores.length ? `s${manifestScores.length + 1}` : 'main', scoreIds, 'main');
        const ext = sc.format === 'alphatex' ? 'atex' : sc.format === 'midi' ? 'mid' : sc.format;
        const path = archivePath('score', usedSource.path ? baseName(usedSource.path) : `${id}.${ext}`);
        files.set(path, bytes);
        const entry = { id, path, format: sc.format, sha256: sha, size: bytes.length };
        if (typeof sc.label === 'string' && sc.label) entry.label = sc.label;
        const scoreClaim = cleanProvenance(sc.meta?.provenance ?? sc.provenance);
        if (scoreClaim) entry.provenance = scoreClaim;   // SPEC section 6.5: where the tab came from, as a name; never its address
        if (usedSource.kind === 'book' && sc.bookRange) {
            if (Number.isInteger(sc.bookRange.startPage)) entry.startPage = sc.bookRange.startPage;
            if (Number.isInteger(sc.bookRange.endPage)) entry.endPage = sc.bookRange.endPage;
            warn('book-pdf-whole', { sha256: sha });
        }
        manifestScores.push(entry);
        scoreIdBySha.set(sha, id);
        if (sc.sha256 && sc.sha256 !== sha) scoreIdBySha.set(sc.sha256, id);   // the view's mappings name a text tab by its id
    }
    if (!manifestScores.length) throw new Error('nothing to export: this song has no score that could be read');
    const scoreFormat = new Map(manifestScores.map((s) => [s.id, s.format]));
    const scoreArchivePath = new Map(manifestScores.map((s) => [s.id, s.path]));
    const playedByScoreId = new Map();

    // ---- audio sources: a file is embedded once however many recordings name it
    const audioByKey = new Map();
    let audioFiles = 0;
    const embedAudio = async (src, packRel, packIsFallback = false) => {
        const identity = src.sha256 ? `a:${src.sha256}` : `${packRel ?? ''}#${src.path}`;
        if (audioByKey.has(identity)) return audioByKey.get(identity);
        let data, size, sha = src.sha256;
        // a recording that a pack provides names its audio inside the pack; one that song.json names, in the folder. When both name it, the folder's file is used if it is there.
        if (packRel && packIsFallback && await store.stat(`${view.path}/${src.path}`)) packRel = null;
        if (packRel) {
            const { opened, source } = await openPack(packRel);
            const range = opened.range(src.path);
            if (range) { data = { source, start: range.start, end: range.end }; size = range.end - range.start; }
            else { data = await opened.file(src.path); size = data.length; }
        } else {
            const path = `${view.path}/${src.path}`;
            const st = await store.stat(path);
            if (!st) throw new Error(`${src.path} is gone`);
            data = await whole(path);
            size = data.length;
        }
        if (!sha) { sha = await sha256(data instanceof Uint8Array ? data : await readRange(data)); }
        const archive = archivePath('audio', baseName(src.path));
        files.set(archive, data);
        audioFiles++;
        const out = { path: archive, size, sha256: sha };
        audioByKey.set(identity, out);
        return out;
    };
    const specSources = async (sources, packRel, recId, packIsFallback = false) => {
        const out = [];
        for (const src of sources || []) {
            try {
                if (src.type === 'youtube' && src.videoId) out.push({ type: 'youtube', videoId: src.videoId, ...(src.offsetMs !== undefined ? { offsetMs: src.offsetMs } : {}) });
                else if (src.type === 'url' && src.url) out.push({ type: 'url', url: src.url, ...(src.mime ? { mime: src.mime } : {}), ...(src.offsetMs !== undefined ? { offsetMs: src.offsetMs } : {}) });
                else if (src.type === 'file' && src.path) {
                    const packOf = packOfKey(src);
                    const e = await embedAudio(src, packOf || packRel, !packOf && packIsFallback);
                    out.push({ type: 'file', path: e.path, size: e.size, sha256: e.sha256, ...(src.mime ? { mime: src.mime } : {}), ...(src.offsetMs !== undefined ? { offsetMs: src.offsetMs } : {}), ...(src.durationMs !== undefined ? { durationMs: src.durationMs } : {}) });
                } else warn('source-not-exported', { recording: recId, type: src.type });
            } catch (err) { warn('source-skipped', { recording: recId, path: src.path, reason: err.message }); }
        }
        return out;
    };

    // ---- recordings; ids are made spec-safe and mapped for syncFrom
    const recIds = new Set(), idMap = new Map(), syncEntries = {};
    const manifestRecordings = [];
    const pick = Object.values(view.selected || {});
    // the Original's pick leads (the first recording is the pack's default), then the other picks
    const defaultStems = view.selected?.original ? [] : (view.stemDefault?.parts || []).map((x) => x.id);   // a pack's stems, still the default
    const rank = (r) => (r.id === view.selected?.original || defaultStems.includes(r.id) ? 2 : pick.includes(r.id) ? 1 : 0);
    const recs = [...view.recordings].sort((a, b) => rank(b) - rank(a));
    // The sync files of one recording, written under its exported id: { <score id>: archive path }
    const exportSyncs = async (id, syncs) => {
        const sync = {};
        for (const s of syncs || []) {
            const scoreId = scoreIdBySha.get(s.score);
            if (!scoreId || sync[scoreId]) { if (!scoreId) warn('sync-score-missing', { recording: id }); continue; }
            let raw = s.data;
            if (isBarTimes(raw)) {
                if (!playedByScoreId.has(scoreId)) {
                    const bytes = files.get(scoreArchivePath.get(scoreId));
                    playedByScoreId.set(scoreId, bytes ? await readPlayedBars(bytes) : null);
                }
                raw = placeBarTimeSync(raw, scoreFormat.get(scoreId), playedByScoreId.get(scoreId));
                if (!raw) { warn('sync-invalid', { recording: id, score: scoreId, reason: 'the list of bar times does not fit the bars the score plays' }); continue; }
            }
            const data = specSyncFile(raw, { recording: id, score: scoreId });
            const errs = validateSync(data, scoreFormat.get(scoreId));
            if (errs.length) { warn('sync-invalid', { recording: id, score: scoreId, reason: errs[0] }); continue; }
            const text = new TextEncoder().encode(`${JSON.stringify(data, null, 2)}\n`);
            const path = archivePath('sync', `${id}-${scoreId}.json`);
            files.set(path, text);
            sync[scoreId] = path;
            syncEntries[path] = { size: text.length, sha256: await sha256(text) };
        }
        return Object.keys(sync).length ? sync : null;
    };
    for (const rec of recs) {
        const stemGroup = rec.stemGroup;
        if (stemGroup || (rec.role === 'stem' && rec.stems?.length)) {
            // a stem group folder: each stem file is a recording of its own with role stem (the mix link and levels are app-side and not exported)
            let lead = null;
            for (const st of rec.stems || []) {
                const id = makeId(`${rec.id}-${st.label || st.id}`, recIds, 'stem');
                const sources = await specSources(st.sources, null, id);
                if (!sources.length) continue;
                const out = { id, role: 'stem', label: st.label || id, ...(cleanProvenance(st.provenance) ? { provenance: cleanProvenance(st.provenance) } : {}), sources, ...(st.stem?.instrument ? { stem: { instrument: st.stem.instrument } } : {}) };
                // the set's mapping goes on its first stem, and the others share it
                if (!lead) {
                    lead = out;
                    const sync = await exportSyncs(id, rec.syncs);
                    if (sync) out.sync = sync;
                    idMap.set(rec.id, id);
                } else if (lead.sync) out.syncFrom = lead.id;
                manifestRecordings.push(out);
            }
            continue;
        }
        const packOrigin = rec.origins?.find((o) => o.kind === 'pack');
        const id = makeId(rec.id, recIds, 'rec');
        idMap.set(rec.id, id);
        const out = { id, role: typeof rec.role === 'string' && rec.role ? rec.role : 'alternate' };
        if (typeof rec.label === 'string' && rec.label) out.label = rec.label;
        if (cleanProvenance(rec.provenance)) out.provenance = cleanProvenance(rec.provenance);
        out.sources = await specSources(rec.sources, packOrigin ? packOrigin.pack : null, id, true);
        if (rec.stems?.length && packOrigin) {
            const stems = [];
            for (const st of rec.stems) {
                const sources = await specSources(st.sources, packOrigin.pack, id);
                if (sources.length && ID_RE.test(st.id)) stems.push({ id: st.id, ...(st.label ? { label: st.label } : {}), ...(cleanProvenance(st.provenance) ? { provenance: cleanProvenance(st.provenance) } : {}), sources, ...(st.stem ? { stem: st.stem } : {}) });
            }
            if (stems.length) out.stems = stems;
        }
        const sync = await exportSyncs(id, rec.syncs);
        if (sync) out.sync = sync;
        if (rec.syncFrom) out.__syncFrom = [rec.syncFrom, rec.syncOffsetMs];
        manifestRecordings.push(out);
    }
    for (const r of manifestRecordings) {
        if (!r.__syncFrom) continue;
        const [from, offset] = r.__syncFrom;
        delete r.__syncFrom;
        const mapped = idMap.get(from);
        if (mapped && mapped !== r.id) { r.syncFrom = mapped; if (Number.isInteger(offset)) r.syncOffsetMs = offset; } else warn('syncFrom-dropped', { recording: r.id });
    }
    const keepRecordings = manifestRecordings.filter((r) => {
        if (r.sources.length || r.sync || r.stems || r.syncFrom) return true;
        warn('recording-skipped', { recording: r.id, reason: 'nothing of it could be exported' });
        return false;
    });
    // a syncFrom that points at a recording that was dropped is dropped too
    const kept = new Set(keepRecordings.map((r) => r.id));
    for (const r of keepRecordings) if (r.syncFrom && !kept.has(r.syncFrom)) { delete r.syncFrom; delete r.syncOffsetMs; warn('syncFrom-dropped', { recording: r.id }); }

    // ---- the manifest: spec fields only
    const song = {};
    if (view.title) song.title = view.title;
    if (view.artist) song.artist = view.artist;
    if (view.album) song.album = view.album;
    if (Number.isInteger(view.year)) song.year = view.year;
    if (Number.isInteger(view.trackNumber) && view.trackNumber >= 0) song.trackNumber = view.trackNumber;
    const ids = {};
    if (typeof view.ids?.isrc === 'string') ids.isrc = view.ids.isrc;
    const mb = Object.fromEntries(['recording', 'artist', 'release', 'releaseGroup'].filter((k) => UUID.test(view.ids?.musicbrainz?.[k] ?? '')).map((k) => [k, view.ids.musicbrainz[k]]));
    if (Object.keys(mb).length) ids.musicbrainz = mb;
    if (Object.keys(ids).length) song.ids = ids;
    const onePackId = view.packIds?.length === 1 && ID_RE.test(view.packIds[0]) ? view.packIds[0] : null;
    // sync files of recordings that were dropped are not archived
    const wanted = new Set(keepRecordings.flatMap((r) => Object.values(r.sync || {})));
    for (const p of [...files.keys()]) if (p.startsWith('sync/') && !wanted.has(p)) files.delete(p);
    const manifest = {
        format: 'mpak', version: 1, id: onePackId || await derivedPackId(manifestScores[0].sha256),
        createdAt: new Date(now).toISOString(), generator,
        song, scores: manifestScores, ...(keepRecordings.length ? { recordings: keepRecordings } : {}),
        ...(wanted.size ? { entries: Object.fromEntries([...wanted].map((p) => [p, syncEntries[p]])) } : {}),
    };
    // The song's guitar rig and tone changes (SPEC section 15)
    if (rig) {
        try {
            const bundle = await readSongRig(store, view);
            if (bundle) addToPack(manifest, files, bundle);
        } catch (err) { console.warn('[rig] could not be read for the export:', err); warn('rig-unreadable'); }
    }
    const errs = validateManifest(manifest);
    if (errs.length) throw new Error(`the pack would not be valid: ${errs[0]}`);

    const { parts } = await buildMpak(manifest, files);
    const blob = await partsToBlob(parts, 'application/vnd.mpak+zip');
    const filename = `${safeEntryName([view.artist, view.title].filter(Boolean).join(' - ') || baseName(view.path))}.mpak`;
    return { blob, filename, manifest, warnings, counts: { scores: manifestScores.length, recordings: keepRecordings.length, sync: wanted.size, audioFiles } };
}

/** The pack a recording's file source is keyed to (`pf:<pack>#...`), else null. */
function packOfKey({ key }) {
    return typeof key === 'string' && key.startsWith('pf:') ? key.slice(3, key.indexOf('#')) : null;
}

async function readRange({ source, start, end }) {
    const out = new Uint8Array(end - start);
    for (let at = start; at < end; at += CHUNK) out.set(await source.read(at, Math.min(end, at + CHUNK)), at - start);
    return out;
}

/** A Blob from zip parts: byte parts as they are, source ranges read in 1 MiB steps. */
async function partsToBlob(parts, type) {
    const chunks = [];
    for (const part of parts) {
        if (part instanceof Uint8Array) chunks.push(part);
        else for (let at = part.start; at < part.end; at += CHUNK) chunks.push(await part.source.read(at, Math.min(part.end, at + CHUNK)));
    }
    return new Blob(chunks, { type });
}

/**
 * Bulk export: one pack per song view. Each finished pack goes to `sink({ name, filename, blob, path })` at once and is not kept, so a large library is never all in memory.
 * A song that cannot be exported is listed in `failed` with its reason and the rest carry on. Books are not songs and are listed in `skipped`.
 * Resolves { exported, failed: [{ path, reason }], skipped: [{ path, reason }], warnings: [{ path, code, ... }] }.
 */
export async function exportTreeAsMpaks(store, views, { sink, onProgress = () => {}, now = Date.now(), prepare = (view) => view } = {}) {
    const out = { exported: 0, failed: [], skipped: [], warnings: [] };
    let n = 0;
    for (const view of views) {
        onProgress({ phase: 'export', current: ++n, total: views.length, name: view.path });
        if (view.kind === 'book') { out.skipped.push({ path: view.path, reason: 'a book is not a song' }); continue; }
        try {
            const r = await exportSongAsMpak(store, await prepare(view), { now });
            await sink({ name: `${view.path}.mpak`, filename: r.filename, blob: r.blob, path: view.path });
            out.exported++;
            for (const w of r.warnings) out.warnings.push({ path: view.path, ...w });
        } catch (err) { out.failed.push({ path: view.path, reason: err.message }); }
    }
    return out;
}
