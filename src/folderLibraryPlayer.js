// folderLibraryPlayer.js
// What the player reads and writes for a song opened by path (plan: song-folder-library-plan.md,
// wiring step 3). The player keeps everything under a "song key" string; for a path song that key names the folder and the tab, so
// the places that already take a key (syncStore, audioFileStore, the slot choices) can ask this module instead of localStorage:
//   * reads come from the merged view (`getSong(path)`), through `syncFor` with the mappingStale rule, so the player sees the
//     song's recordings, the selected ones and each recording's mapping for the open score;
//   * a write is applied here at once (an overlay the reads see) and handed to the library, which writes it to its own IndexedDB
//     store (a `<Tab>/sync/<recording id>.json` or the song-level `sync/`, and song.json with ifVersion), never to a per-key record;
//   * every other localStorage entry a path key would make stays in memory for the session (`keyStorage`), so no per-key record is made.
// Flag off: `pathPlayerKey` is null, no key carries the mark, and every function here answers "not a path key" at once, so the
// callers' old code runs unchanged. The word for the person is "mapping"; on disk and in code it stays sync.
import { blobSource } from './audioSync/blobSource.js';
import { isSyncStub } from './storage/packSyncs.js';
import { SLOTS, partOfRole } from './audioSync/slots.js';
import { pathLibrary, getFolderLibrary, isLibraryPath } from './folderLibraryPath.js';
import { syncFor } from './storage/songView.js';
import { isBarTimes, readDirectory, readEntry, entryRange } from './mpak/pack.js';
import { resolveCachedBarTimeSync } from './storage/barTimeSyncs.js';
import { showToast } from './utils/toast.js';
import { getInstrumentMode } from './utils/tuningUtils.js';
import { holdForSongLoad } from './utils/songLoadHold.js';

export const PATH_KEY_MARK = 'folderlib~';
const AUDIO_MARK = 'libaudio~';
/** The kinds of recording a person can say an added audio file is. */
export const AUDIO_ROLES = Object.freeze(['original', 'backing', 'solo', 'alternate']);
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const lower = (s) => String(s).toLowerCase();

const registry = new Map();   // lower-cased song key -> context { key, path, tabId, lib, overlay, created, selected, session }
const PACK_CACHE_MS = 30000;
const packDirCache = new Map(); // pack path and size -> { at, promise } of its entries, read once for all the stems

// ---- keys -------------------------------------------------------------------------------------------------------------------

/** `folderlib~<encoded path>|<tab id> <Artist - Title>`: one key per tab of a path song, readable after the mark is dropped. */
export function makePathKey(path, tabId, base) {
    return `${PATH_KEY_MARK}${encodeURIComponent(path)}|${tabId || ''} ${base || ''}`.trimEnd();
}
export const isPathKey = (key) => typeof key === 'string' && key.includes(PATH_KEY_MARK);

/** The song key for the reader's state when it holds a path song; null otherwise, so the caller's own key stands. */
export function pathPlayerKey(ps, lib = getFolderLibrary()) {
    if (!ps || !pathLibrary(ps.librarySongId, lib)) return null;
    const base = [ps.artist, ps.title].filter(Boolean).join(' - ') || ps.filename || '';
    const key = makePathKey(ps.librarySongId, ps.tabId, base);
    const id = lower(key);
    let ctx = [...registry.values()].find((c) => c.path === ps.librarySongId && (c.tabId || '') === (ps.tabId || ''));
    if (!ctx) ctx = { path: ps.librarySongId, tabId: ps.tabId || null, lib, overlay: new Map(), created: new Map(), selected: {}, session: new Map(), restore: new Map(), keys: new Set() };
    ctx.lib = lib;
    ctx.keys.add(id);
    registry.set(id, ctx);
    return key;
}

/** The context for a key the player uses: the song key itself, `score:<sha256>:<song key>` or `text:<song key>`. Null for any other key. */
export function pathCtxOf(key) {
    if (!isPathKey(key)) return null;
    const i = key.indexOf(PATH_KEY_MARK);
    const ctx = registry.get(lower(key.slice(i)));
    if (!ctx || !pathLibrary(ctx.path, ctx.lib)) return null;
    const m = /^score:([0-9a-f]{64}):/i.exec(key);
    return { ctx, scoreSha: m ? m[1].toLowerCase() : ctx.tabId, scoreKey: key.startsWith('score:') || key.startsWith('text:') };
}

export const forgetPathContexts = () => { registry.clear(); packDirCache.clear(); };

// ---- recordings as media ----------------------------------------------------------------------------------------------------

export const pathAudioId = (path, recordingId) => `${AUDIO_MARK}${encodeURIComponent(path)}|${encodeURIComponent(recordingId)}`;
export function parsePathAudioId(id) {
    if (typeof id !== 'string' || !id.startsWith(AUDIO_MARK)) return null;
    const [p, r] = id.slice(AUDIO_MARK.length).split('|');
    try { return { path: decodeURIComponent(p), recordingId: decodeURIComponent(r) }; } catch { return null; }
}
export const isPathAudioId = (id) => typeof id === 'string' && id.startsWith(AUDIO_MARK);

export function mediaKeyOf(media) {
    if (media?.kind === 'youtube' && media.videoId) return `yt_${media.videoId}`;
    if (media?.kind === 'local' && media.audioId) return `local_${media.audioId}`;
    return null;
}

const mimeOf = (name) => ({ mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm' }[(/\.([^.]+)$/.exec(name || '') || [])[1]?.toLowerCase()] || 'audio/mpeg');

/** The stem files of a stem group recording that are in the folder (a listed file that is gone is left out): [{ file, name, instrument, audioId, sha256 }], in stems.json order. */
export function stemGroupFiles(view, rec) {
    if (!rec?.stemGroup) return [];
    const gone = new Set((view?.missing || []).filter((m) => m.recording === rec.id).map((m) => m.path));
    return rec.stemGroup.stems.filter((x) => !gone.has(x.path)).map((x) => {
        const source = rec.sources.find((s) => s.path === x.path);
        return { file: x.file, name: x.name, instrument: x.instrument, audioId: pathAudioId(view.path, `${rec.id}/${x.file}`), sha256: source?.sha256 || '', size: source?.size || 0, durationMs: source?.durationMs ?? null };
    });
}

/** The media a view recording stands for: its first YouTube source and its first audio file; a stem group (stems.json folder) stands for each of its stem files. */
export function mediaOfRecording(path, rec, view = null) {
    const out = [];
    if (rec.stemGroup) {
        for (const f of stemGroupFiles(view || { path, missing: [] }, rec)) out.push({ kind: 'local', audioId: f.audioId, name: f.file, durationMs: f.durationMs, size: f.size, fingerprint: f.sha256 });
        return out;
    }
    const yt = rec.sources.find((s) => s.type === 'youtube' && s.videoId);
    if (yt) out.push({ kind: 'youtube', videoId: yt.videoId });
    const file = !rec.stems && rec.sources.find((s) => s.type === 'file' && s.path);
    if (file) out.push({ kind: 'local', audioId: pathAudioId(path, rec.id), name: baseName(file.path), durationMs: file.durationMs ?? null, size: file.size || 0, fingerprint: file.sha256 || '' });
    return out;
}

const viewOf = (ctx) => ctx.lib.getSong(ctx.path);

/** [{ recordingId, role, media, created? }] for the open song: the view's recordings, then those this session made. */
export function listMedia(ctx) {
    const view = viewOf(ctx);
    const out = [];
    for (const rec of view?.recordings || []) for (const media of mediaOfRecording(ctx.path, rec, view)) out.push({ recordingId: rec.id, role: rec.role, media });
    for (const c of ctx.created.values()) if (!out.some((o) => mediaKeyOf(o.media) === mediaKeyOf(c.media))) out.push(c);
    return out;
}

export const findMedia = (ctx, media) => listMedia(ctx).find((o) => mediaKeyOf(o.media) === mediaKeyOf(media)) || null;

// ---- where a video is listed ----------------------------------------------------------------------------------------------


/** The open path song's YouTube videos as [{ videoId, part }], `part` from the recording's role. Null for any other key. */
export function pathVideos(key) {
    const hit = pathCtxOf(key);
    if (!hit) return null;
    return listMedia(hit.ctx).filter((o) => o.media.kind === 'youtube').map((o) => ({ videoId: o.media.videoId, part: partOfRole(o.role) }));
}

/** Whether removing the video keeps its mapping: its recording also holds audio, which the mapping serves too. */
export function pathVideoSharesRecording(key, videoId) {
    const hit = pathCtxOf(key);
    if (!hit) return false;
    return (viewOf(hit.ctx)?.recordings || []).some((r) => r.sources.some((s) => s.videoId === videoId) && r.sources.some((s) => s.type !== 'youtube'));
}

/** The remembered-video lists (device-local) of every tab of a song, for one part: [storage key]. */
function historyKeys(path, part) {
    const prefix = `yt_videos_${encodeURIComponent(lower(makePathKey(path, '', '')))}`;
    return deviceLocalKeys().filter((k) => k.startsWith(prefix) && k.endsWith(`_${part}`));
}
const historyOf = (k) => { try { const v = JSON.parse(deviceLocalGet(k) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
function dropFromHistory(path, part, videoId) {
    for (const k of historyKeys(path, part)) {
        const list = historyOf(k);
        const next = list.filter((e) => e?.videoId !== videoId);
        if (next.length !== list.length) deviceLocalSet(k, next.length ? JSON.stringify(next) : '');
    }
}

/** This session's own picks for the song give way to what was just written to song.json. */
function forgetSessionVideo(path) {
    for (const ctx of new Set(registry.values())) {
        if (ctx.path !== path) continue;
        ctx.selected = {};
        for (const k of [...ctx.session.keys()]) if (/^yt_(track|pick)_/.test(k)) ctx.session.delete(k);
    }
}

async function changeVideo(key, op, videoId, from, to = null) {
    const hit = pathCtxOf(key);
    if (!hit) return null;
    const { ctx } = hit;
    const listedElsewhere = SLOTS.find((s) => s !== from && historyKeys(ctx.path, s).some((k) => historyOf(k).some((e) => e?.videoId === videoId))) || false;
    const out = await queueWrite(ctx, () => ctx.lib.housekeep(op, ctx.path, { videoId, from, ...(to ? { to } : {}), listedElsewhere }), 'choice');
    if (!out?.ok) return out || { ok: false };
    dropFromHistory(ctx.path, from, videoId);
    for (const c of registry.values()) {
        if (c.path !== ctx.path) continue;
        for (const [id, made] of c.created) if (made.media.videoId === videoId) {
            c.created.delete(id);
            for (const k of [...c.overlay.keys()]) if (k.startsWith(`${id}|`)) c.overlay.delete(k);
        }
        if (op === 'removeVideo') for (const k of [...c.overlay.keys()]) if (k.startsWith(`yt-${videoId}|`)) c.overlay.delete(k);
    }
    forgetSessionVideo(ctx.path);
    return out;
}

/** Saves a video's move from `from` to the part `to` in the song. Resolves null for a key that is not a path song, else { ok }. */
export const pathMoveVideo = (key, videoId, from, to) => changeVideo(key, 'moveVideo', videoId, from, to);
/** Saves the removal of a video's listing in `from` (see folderLibraryHousekeeping.removeVideo). Resolves null for a key that is not a path song, else { ok }. */
export const pathRemoveVideo = (key, videoId, from) => changeVideo(key, 'removeVideo', videoId, from);

/**
 * Saves the removal of an audio file of the open path song: its recording leaves song.json and its files and mappings leave the
 * song folder (see folderLibraryHousekeeping.removeAudio). A stem set goes as a whole. Resolves null for a key or id that is not a
 * path song's, else { ok, reason? }.
 */
export async function pathRemoveAudio(key, audioId) {
    const hit = pathCtxOf(key);
    const ref = parsePathAudioId(audioId);
    if (!hit || !ref || ref.path !== hit.ctx.path) return null;
    const { ctx } = hit;
    const recordingId = ref.recordingId.split('/')[0];   // `<stem group id>/<file>`
    const out = await queueWrite(ctx, () => ctx.lib.housekeep('removeAudio', ctx.path, { recordingId, confirmed: true }), 'audio');
    if (!out?.ok) return out || { ok: false };
    for (const c of new Set(registry.values())) {
        if (c.path !== ctx.path) continue;
        for (const [role, pick] of Object.entries(c.selected)) if (pick === recordingId) delete c.selected[role];
        for (const [k, v] of [...c.session]) if (parsePathAudioId(v)?.recordingId.split('/')[0] === recordingId) c.session.delete(k);
        if (!viewOf(c)?.recordings.some((r) => r.id === recordingId)) for (const k of [...c.overlay.keys()]) if (k.startsWith(`${recordingId}|`)) c.overlay.delete(k);
    }
    return out;
}

// ---- mappings (sync records) ------------------------------------------------------------------------------------------------

const scoreOf = (view, sha) => (view?.scores || []).find((s) => s.sha256 === sha) || null;

/**
 * The stored form of one recording's mapping for the open score: { version: 2, media, anchorType, points, updatedAt } with Music Pack points,
 * plus `mappingStale` and `borrowedFrom` (the default tab's bar mapping a tab reads through). Null when there is none. A bar mapping answers
 * for the song key, a PDF or text one for the `score:` key, as in the old store.
 */
export function mappingRecord(key, media) {
    const hit = pathCtxOf(key);
    return hit ? buildRecord(hit.ctx, hit.scoreSha, hit.scoreKey, media, key) : null;
}

/** Diagnostic snapshot when a mapping unexpectedly reads empty: names which check in buildRecord returned null. */
export function diagnoseMapping(key, media) {
    const hit = pathCtxOf(key);
    if (!hit) return { reason: isPathKey(key) ? 'no-path-ctx' : 'not-path-key' };
    const { ctx, scoreSha, scoreKey } = hit;
    const view = viewOf(ctx);
    const found = findMedia(ctx, media);
    if (!found) return { reason: 'no-media', mediaId: media?.audioId || media?.videoId || null, hasView: Boolean(view), recordings: view?.recordings?.length ?? 0 };
    const overKey = `${found.recordingId}|${scoreSha}`;
    const over = ctx.overlay.get(overKey);
    if (over && !over.points?.length) return { reason: 'overlay-empty', overKey, pendingWrites: ctx.pendingWrites || 0, keep: Boolean(over.keep) };
    const e = syncFor(view, found.recordingId, scoreSha);
    if (!e || (e.anchorType === 'bar') === scoreKey) return { reason: 'no-sync-in-view', recordingId: found.recordingId, scoreSha, scoreKey, anchorType: e?.anchorType ?? null };
    if (isSyncStub(e.data)) return { reason: 'sync-not-read', recordingId: found.recordingId, count: e.data.count };
    if (isBarTimes(e.data)) {
        const targetSha = e.borrowedFrom || e.score || scoreSha;
        const placed = resolveCachedBarTimeSync(targetSha, scoreOf(view, targetSha)?.format, e.data);
        if (!placed) return { reason: 'unplaced-bar-times', recordingId: found.recordingId, targetSha, count: e.data?.points?.length ?? 0 };
        return { reason: 'ok', count: placed.points?.length ?? 0 };
    }
    return { reason: 'ok', count: e.data?.points?.length ?? 0 };
}

function buildRecord(ctx, scoreSha, scoreKey, media, key) {
    const found = findMedia(ctx, media);
    if (!found) return null;
    const overKey = `${found.recordingId}|${scoreSha}`;
    const over = ctx.overlay.get(overKey);
    if (over) {
        if (over.points.length) return { version: 2, media, anchorType: over.anchorType, points: over.points, updatedAt: over.updatedAt, ...(over.autoMapVersion ? { autoMapVersion: over.autoMapVersion } : {}), restore: over.restore };
        if (!ctx.pendingWrites && !over.keep) {
            console.warn('[Folder Library] cleared stale empty overlay:', overKey);
            ctx.overlay.delete(overKey);
        }
        else return null;
    }
    const view = viewOf(ctx);
    const e = syncFor(view, found.recordingId, scoreSha);
    if (!e || (e.anchorType === 'bar') === scoreKey) return null;
    let data = e.data;
    if (isSyncStub(data)) return null;   // its pack could not be read
    if (isBarTimes(data)) {
        const targetSha = e.borrowedFrom || e.score || scoreSha;
        data = resolveCachedBarTimeSync(targetSha, scoreOf(view, targetSha)?.format, data);
        if (!data) return null;
    }
    const autoMapVersion = Number.isInteger(data?.autoMapVersion) && data.autoMapVersion >= 1 ? data.autoMapVersion : null;
    return {
        version: 2, media, anchorType: e.anchorType, points: data.points, updatedAt: 0,
        ...(autoMapVersion !== null ? { autoMapVersion } : {}),
        ...(e.stale === true ? { mappingStale: true } : {}), ...(e.borrowedFrom ? { borrowedFrom: key } : {}),
    };
}

/** Every PDF or text mapping of a recording over all scores of the open song (what the old store found under `score:<sha256>:<key>`). */
export function pdfMappingRecords(key, media) {
    const hit = pathCtxOf(key);
    if (!hit) return null;
    return (viewOf(hit.ctx)?.scores || []).map((sc) => buildRecord(hit.ctx, sc.sha256, true, media, key)).filter(Boolean);
}

/**
 * Applies a saved mapping at once (the overlay the reads see) and queues its write. `stored` is { anchorType, points (Music Pack points),
 * updatedAt, restore? }. A YouTube video the song does not have yet becomes a recording `yt-<videoId>`. Returns false when the recording cannot be named
 * (an audio file the song does not hold: adding audio is not built).
 */
export function commitMapping(key, media, stored) {
    const hit = pathCtxOf(key);
    if (!hit) return false;
    const { ctx, scoreSha } = hit;
    let found = findMedia(ctx, media);
    if (!found && media?.kind === 'youtube') {
        const role = partOfRole(/feature (\w+)/.exec(media.label || '')?.[1]);   // the source's tag; it is not stored, so the role keeps it
        found = { recordingId: `yt-${media.videoId}`, role, media, created: true };
        ctx.created.set(found.recordingId, found);
    }
    if (!found || !scoreSha) return false;
    const overKey = `${found.recordingId}|${scoreSha}`;
    ctx.overlay.set(overKey, stored);
    const newRecording = found.created && !viewOf(ctx)?.recordings.some((r) => r.id === found.recordingId)
        ? { id: found.recordingId, role: found.role || 'original', sources: [{ type: 'youtube', videoId: media.videoId }] } : null;
    queueWrite(ctx, async () => {
        try {
            const out = await ctx.lib.writeMapping(ctx.path, { scoreSha, recordingId: found.recordingId, anchorType: stored.anchorType, points: stored.points, autoMapVersion: stored.autoMapVersion ?? null, newRecording });
            if (out?.ok === false && ctx.overlay.get(overKey) === stored) stored.keep = true;
            return out;
        } catch (err) {
            if (ctx.overlay.get(overKey) === stored) stored.keep = true;
            throw err;
        }
    }, 'mapping');
    return true;
}

/** Every recording of the open song that has a mapping for this key, as mappingRecord gives it. */
export function mappingRecords(key) {
    const hit = pathCtxOf(key);
    if (!hit) return null;
    return listMedia(hit.ctx).map((o) => mappingRecord(key, o.media)).filter(Boolean);
}

// ---- selected recordings ---------------------------------------------------------------------------------------------------

/** The recording id chosen for a role ('original' | 'backing' | 'solo'): this session's choice first, then the song's. */
export function selectedRecordingId(ctx, role) {
    if (role in ctx.selected) return ctx.selected[role];
    const view = viewOf(ctx);
    const picked = view?.selected?.[role];
    if (picked) return picked;
    // no pick yet: a pack that opens with its stems plays them, in Backing too (without the part being played). The pack's own
    // backing is there only when the set has no such part to leave out
    const set = view?.stemDefault;
    if (!set || (role !== 'original' && role !== 'backing')) return null;
    if (role === 'original' || !set.backing) return set.lead;
    const target = getInstrumentMode() === 'bass' ? 'bass' : 'guitar';
    const played = set.parts.filter((x) => String(x.instrument || '').toLowerCase() === target).length;
    return played > 0 && played < set.parts.length ? set.lead : set.backing;
}

/** The media chosen for a role and kind ('youtube' | 'local'), or null. */
export function selectedMedia(ctx, role, kind) {
    const id = selectedRecordingId(ctx, role);
    return id ? listMedia(ctx).find((o) => o.recordingId === id && o.media.kind === kind)?.media ?? null : null;
}

/** Audio files of the open song, as the audio store lists them. */
export function pathAudioList(key) {
    const hit = pathCtxOf(key);
    if (!hit) return null;
    return listMedia(hit.ctx).filter((o) => o.media.kind === 'local').map((o) => ({
        id: o.media.audioId, name: o.media.name, type: mimeOf(o.media.name), size: o.media.size || 0, durationMs: o.media.durationMs ?? null, fingerprint: o.media.fingerprint,
        peaks: null, songKeys: [key], savedAt: 0, pathAudio: true,
    }));
}

/** The context of any registered tab of a song path (audio bytes do not depend on the tab). */
export const ctxOfPath = (path) => [...registry.values()].find((c) => c.path === path && pathLibrary(c.path, c.lib)) || null;

/**
 * The bytes of a library recording's audio file: a file in the song folder, or a file inside one of the song's packs read in place
 * (the archive is opened through range reads and only that entry is taken; it is never unpacked or copied).
 * @param deps.openPack  async (source) -> opened pack with `file(path)`, for tests; by default only the entry is read
 */
export async function pathAudioFile(id, opts = {}) {
    const path = parsePathAudioId(id)?.path;
    const title = path ? ctxOfPath(path)?.lib.getSong?.(path)?.title : '';
    return holdForSongLoad(title, () => readPathAudio(id, opts));
}

/** Where a path audio id points: its song, its file and its record without the bytes. */
function locatePathAudio(id) {
    const ref = parsePathAudioId(id);
    const ctx = ref && ctxOfPath(ref.path);
    if (!ctx) return null;
    const slash = ref.recordingId.indexOf('/');   // `<stem group id>/<file>`: one stem file of a stem group (a recording id never holds a slash)
    const rec = viewOf(ctx)?.recordings.find((r) => r.id === (slash < 0 ? ref.recordingId : ref.recordingId.slice(0, slash)));
    const src = slash < 0 ? rec?.sources.find((s) => s.type === 'file' && s.path) : rec?.sources.find((s) => s.type === 'file' && s.path === `${rec.stemGroup?.dir}/${ref.recordingId.slice(slash + 1)}`);
    if (!src) return null;
    const meta = { id, name: baseName(src.path), type: mimeOf(src.path), size: 0, durationMs: null, fingerprint: src.sha256 || '', peaks: null, songKeys: [], savedAt: 0 };
    const claim = (slash < 0 ? rec.provenance : rec.stemGroup?.stems?.find((x) => x.path === src.path)?.provenance) || rec.provenance;   // how it came to be (provenance.js)
    if (claim) meta.provenance = claim;
    return { ctx, rec, src, meta };
}

/** One of the song's packs: its range-read `source` and its entries, from the directory alone. Null for a missing file. */
async function packDirectory(ctx, packPath) {
    const source = await ctx.lib.fileSource?.(packPath);
    if (!source) return null;
    const key = `${packPath}\n${source.size}`;
    let held = packDirCache.get(key);
    if (!held || Date.now() - held.at >= PACK_CACHE_MS) {
        held = { at: Date.now(), promise: readDirectory(source) };
        held.promise.catch(() => packDirCache.delete(key));
        packDirCache.set(key, held);
    }
    return { source, entries: await held.promise };
}

/** The first of the song's packs that holds the recording, as `{ source, entry }`, or null. */
async function packedEntry({ ctx, rec, src }) {
    for (const o of rec.origins.filter((x) => x.kind === 'pack')) {
        try {
            const dir = await packDirectory(ctx, `${ctx.path}/${o.pack}`);
            const entry = dir?.entries.find((e) => e.name === src.path);
            if (entry) return { source: dir.source, entry };
        } catch { /* the next pack may hold it */ }
    }
    return null;
}

/**
 * The bytes of the recording from one of the song's packs, or null. Only its entry is read: opening the pack would also
 * read every score, and a phone cannot hold those beside a long song.
 */
async function packedAudio(at, openPack) {
    if (!openPack) {
        const found = await packedEntry(at);
        try { return found ? await readEntry(found.source, found.entry) : null; } catch { return null; }
    }
    for (const o of at.rec.origins.filter((x) => x.kind === 'pack')) {
        try {
            const source = await at.ctx.lib.fileSource?.(`${at.ctx.path}/${o.pack}`);
            const bytes = source && await (await openPack(source)).file(at.src.path);
            if (bytes) return bytes;
        } catch { /* the next pack may hold it */ }
    }
    return null;
}

/**
 * `size` and `read(start, end)` over the recording where it lies in a pack, or null when no pack stores it uncompressed:
 * a long song's stems are together far too large to hold in memory.
 */
async function packedSource(at) {
    const found = await packedEntry(at);
    const range = found && entryRange(found.entry);
    if (!range) return null;
    const size = range.end - range.start;
    return { size, read: (start, end) => found.source.read(range.start + start, range.start + Math.min(end, size)) };
}

async function readPathAudio(id, { openPack }) {
    const at = locatePathAudio(id);
    if (!at) return null;
    const { ctx, src, meta } = at;
    // the file in the song folder first; else the entry of a pack that holds the recording (a source with a hash is keyed by its hash, so the pack comes from the origins)
    let bytes = null;
    try { bytes = await ctx.lib.readFile?.(`${ctx.path}/${src.path}`); } catch { bytes = null; }
    bytes ||= await packedAudio(at, openPack);
    if (!bytes) return null;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const data = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    return { ...meta, size: data.byteLength, data };
}

/**
 * `pathAudioFile` with `size` and `read(start, end)` in place of `data`: a file in the song folder is read where it is.
 * A recording only a pack holds is read where it is in the pack; one the pack compressed is read whole once. Null for a
 * file that is not there.
 */
export function pathAudioSource(id, opts = {}) {
    const ref = parsePathAudioId(id);
    const title = ref ? ref.path.slice(ref.path.lastIndexOf('/') + 1) : '';
    return holdForSongLoad(title, async () => {
        const at = locatePathAudio(id);
        if (!at) return null;
        const { ctx, src, meta } = at;
        let file = null;
        try { file = await ctx.lib.fileSource?.(`${ctx.path}/${src.path}`); } catch { file = null; }
        if (file) return { ...meta, size: file.size, read: file.read };
        const inPack = opts.openPack ? null : await packedSource(at);
        if (inPack) return { ...meta, ...inPack };
        const bytes = await packedAudio(at, opts.openPack);
        return bytes ? { ...meta, ...blobSource(bytes) } : null;
    });
}

/**
 * Adds an audio file to the open path song: a file in the song folder and a `recordings` entry in song.json (folderLibraryWrite.writeAudio),
 * written to the flag-gated library store only. The recording is not chosen for a slot here. Resolves the metadata the audio store gives a path audio file
 * (its id is the one `getAudioFile` reads). Throws when the file cannot be added, so the caller's own error message shows.
 */
export async function pathSaveAudio(key, { name, type, data, durationMs = null, role = null, provenance = null }) {
    const hit = pathCtxOf(key);
    if (!hit) throw new Error('Adding audio is not available for this song');
    if (!AUDIO_ROLES.includes(role)) throw new Error('Choose what this recording is');   // no automatic role: the add flow asks (audioRoleSheet.js)
    const { ctx } = hit;
    const out = await queueWrite(ctx, () => ctx.lib.addAudio(ctx.path, { name, data, role, provenance }), 'audio');
    if (!out?.ok) throw new Error('The audio file was not added');
    const rec = viewOf(ctx)?.recordings.find((r) => r.id === out.recordingId);
    const src = rec?.sources.find((x) => x.type === 'file');
    return {
        id: pathAudioId(ctx.path, out.recordingId), name: baseName(src?.path || name), type: type || mimeOf(name), size: out.size, durationMs,
        fingerprint: out.sha256, peaks: null, songKeys: [key], savedAt: Date.now(), pathAudio: true,
    };
}

/** What the person reads when a set of stems could not be added completely (the add flow's own error line). */
export const stemsNotAdded = (out, total) => (out?.partial && out.written?.length
    ? `Only ${out.written.length} of ${total} stems were saved. The folder "${out.dir}" was left as it is.`
    : out?.partial ? `The stems were not saved. The folder "${out.dir}" was left as it is.` : 'The stems were not added');

/**
 * Adds a set of stems to the open path song as a stem group folder (a folder with the audio files and a stems.json, see folderLibraryWrite.writeStemGroup), written to the
 * flag-gated library store only. `stems` is [{ name, type, data, label, instrument, durationMs }]. Resolves { lead: the first stem's audio-store metadata (what adoptStemSet takes),
 * count, added } or null when the open song is not a path song (the caller's own flow runs). Throws, with the add flow's own text, when the set was not saved completely: nothing
 * is deleted, so a half-made group stays in the folder and shows as a stem recording with missing files.
 */
export async function pathAddStems(key, { stems, groupName = 'Stems', mixAudioId = null }) {
    const hit = pathCtxOf(key);
    if (!hit) return null;
    const { ctx } = hit;
    const ref = parsePathAudioId(mixAudioId);
    const mix = ref?.path === ctx.path ? ref.recordingId : null;
    const out = await queueWrite(ctx, () => ctx.lib.addStems(ctx.path, { groupName, mix, stems: stems.map((s) => ({ name: s.name, label: s.label, instrument: s.instrument, data: s.data, provenance: s.provenance })) }), 'stems');
    if (!out?.ok) throw new Error(stemsNotAdded(out, stems.length));
    if (mix && out.added) await copyMappings(ctx, mix, out.recordingId);
    const view = viewOf(ctx);
    const rec = view?.recordings.find((r) => r.id === out.recordingId);
    const lead = stemGroupFiles(view, rec).find((f) => f.file === out.leadFile);
    if (!lead) throw new Error('The stems were not added');
    return { lead: { id: lead.audioId, name: lead.file, type: stems[0].type || mimeOf(lead.file), size: stems[0].data.byteLength, durationMs: stems[0].durationMs ?? null, fingerprint: lead.sha256, peaks: null, songKeys: [key], savedAt: Date.now(), pathAudio: true }, count: out.files.length, added: out.added };
}

/** Stems split from a recording are on its timeline, so they start with its mappings: a copy each, which stays when the mix is removed. */
async function copyMappings(ctx, from, to) {
    for (const s of viewOf(ctx)?.recordings.find((r) => r.id === from)?.syncs || []) {
        if (s.stale || !s.data?.points?.length) continue;
        await queueWrite(ctx, () => ctx.lib.writeMapping(ctx.path, { scoreSha: s.score, recordingId: to, anchorType: s.anchorType, points: s.data.points }), 'mapping');
    }
}

// ---- keyStorage: localStorage for the slot choices, in memory for a path song ---------------------------------------------------

const SLOT_PATTERNS = [
    { re: /^yt_track_(.+)_(original|backing|solo)$/, kind: 'youtube', write: 'if-picked' },
    { re: /^audio_file_last_(.+)$/, kind: 'local', role: 'original', write: 'never' },   // set on every load: it never becomes a choice
    { re: /^audio_file_(.+)_(original|backing|solo)$/, kind: 'local', write: 'always' },
];
const PICK_RE = /^yt_pick_(.+)_(original|backing|solo)$/;

function ctxOfStorageKey(k) {
    if (typeof k !== 'string' || !k.includes(PATH_KEY_MARK)) return null;
    for (const [id, ctx] of registry) if (k.includes(encodeURIComponent(id)) && pathLibrary(ctx.path, ctx.lib)) return ctx;
    return null;
}
function slotOf(k, ctx) {
    for (const p of SLOT_PATTERNS) {
        const m = p.re.exec(k);
        if (m && [...ctx.keys].some((id) => encodeURIComponent(id) === m[1])) return { kind: p.kind, role: p.role || m[2], write: p.write, enc: m[1] };
    }
    return null;
}

/** What the person reads when a mapping write fails (the status line; "mapping" is the UI word for linking audio or video to a score, agents/ui-copy.md). */
export const MAPPING_NOT_SAVED = 'The mapping was not saved';
/** What the person reads when the choice of a recording for a part could not be written to the song folder. */
export const CHOICE_NOT_SAVED = 'The choice was not saved';
let notifyFailure = (message) => { try { showToast(message, 'error', 6000, 'folderlibrary-write-failed'); } catch { /* no page to show it on */ } };
/** Tests: replaces the function that shows the message (returns the old one). */
export function setWriteFailureNotifier(fn) { const old = notifyFailure; notifyFailure = fn; return old; }

/** The recording meta a path song's stem groups give, in the shape of recordingMeta.js: { `local_<audioId>`: meta }. The folder is the truth for these: they are never stored in the device-local entry. */
function stemGroupMetas(ctx) {
    const view = viewOf(ctx);
    const out = {};
    const set = view?.stemDefault;   // a pack's own stems, which are no stem group folder
    if (set) {
        const parts = set.parts.map((x) => ({ audioId: pathAudioId(view.path, x.id), label: x.label, ...(x.instrument ? { instrument: x.instrument } : {}) }));
        const leadKey = `local_${parts[0].audioId}`;
        out[leadKey] = { role: 'original', label: 'All stems', stems: parts };
        for (const { audioId, ...x } of parts.slice(1)) out[`local_${audioId}`] = { role: 'stem', stemOf: leadKey, ...x };
    }
    for (const rec of view?.recordings || []) {
        const files = stemGroupFiles(view, rec);
        if (!files.length) continue;
        const leadKey = `local_${files[0].audioId}`;
        const mix = rec.stemGroup.mix;   // the recording the set was split from, so it is not offered for splitting again
        out[leadKey] = { role: 'original', label: rec.label || 'Stems', ...(mix ? { splitFrom: `local_${pathAudioId(view.path, mix)}` } : {}), ...(files.length > 1 ? { stems: files.map((f) => ({ audioId: f.audioId, label: f.name, ...(f.instrument ? { instrument: f.instrument } : {}) })) } : {}) };
        files.slice(1).forEach((f) => { out[`local_${f.audioId}`] = { role: 'stem', stemOf: leadKey, label: f.name, ...(f.instrument ? { instrument: f.instrument } : {}) }; });
    }
    return out;
}
const isRecMetaKey = (k) => k.startsWith('rec_meta_');
const parseMap = (text) => { try { const v = JSON.parse(text || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };

/** Writes for one song run one after the other; a failed one is logged, a failed mapping write shows MAPPING_NOT_SAVED, and the session keeps the change in memory. */
function queueWrite(ctx, run, what = 'other') {
    ctx.pendingWrites = (ctx.pendingWrites || 0) + 1;
    ctx.queue = (ctx.queue || Promise.resolve()).then(run).then((out) => {
        if (out && out.ok === false) fail(ctx, out.reason, what);
        return out;
    }, (err) => { fail(ctx, err?.message || 'error', what); return { ok: false, reason: err?.message || 'error' }; })
        .finally(() => { ctx.pendingWrites = Math.max(0, (ctx.pendingWrites || 1) - 1); });
    return ctx.queue;
}
function fail(ctx, reason, what) {
    console.warn('[Folder library] a change was not saved:', reason);
    if (what === 'mapping') notifyFailure(MAPPING_NOT_SAVED, { path: ctx.path, reason });
    else if (what === 'choice') notifyFailure(CHOICE_NOT_SAVED, { path: ctx.path, reason });   // a failed audio add or stem add shows the add flow's own error instead (it throws)
}
/** Resolves when every write queued for the open song has finished (tests, and the player before it closes). */
export const pathWritesDone = (key) => pathCtxOf(key)?.ctx.queue || Promise.resolve();

// Device-local per-song entries of a path song: stem mutes and levels, per-song recording meta, the video history and maps set aside. They are keyed by the full key
// (so by the song's path), kept on this device only, in ONE localStorage entry of their own. The sync sweeps nothing of it (settings never sync),
// a backup takes only the stem mix (backupRestore.js), and nothing is written into song.json or a pack for them.
export const DEVICE_LOCAL_KEY = 'majestictab_folderlib_device';
const DEVICE_LOCAL_RE = /^(stem_mutes_|stem_levels_|rec_meta_|yt_videos_|map_aside_)/;
let deviceStorageOverride = null;
/** Tests: the storage the device-local entry lives in (anything with getItem/setItem); null restores localStorage. */
export const setDeviceLocalStorage = (st) => { deviceStorageOverride = st; };
const deviceStorage = () => { try { return deviceStorageOverride || globalThis.localStorage || null; } catch { return null; } };
/** "Reset data" clears the device-local per-song entry with the other per-song caches. Safe where this device keeps no library (the key is then absent). */
export function clearDeviceLocalEntry() { try { deviceStorage()?.removeItem(DEVICE_LOCAL_KEY); } catch { /* nothing to clear */ } }
function deviceRead() {
    try { const v = JSON.parse(deviceStorage()?.getItem(DEVICE_LOCAL_KEY) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
function deviceWrite(mutate) {
    const all = deviceRead();
    mutate(all);
    try { if (Object.keys(all).length) deviceStorage()?.setItem(DEVICE_LOCAL_KEY, JSON.stringify(all)); else deviceStorage()?.removeItem(DEVICE_LOCAL_KEY); } catch { /* optional: it then stays in memory */ }
}

/** One entry of the device-local store (a string or null), for modules that keep a per-path value on this device (the resume position). */
export const deviceLocalGet = (k) => deviceRead()[k] ?? null;
export const deviceLocalKeys = () => Object.keys(deviceRead());
export const deviceLocalSet = (k, v) => deviceWrite((all) => { if (v) all[k] = String(v); else delete all[k]; });

/**
 * `localStorage` for the keys that name a song: a path song's keys never reach the device storage. A slot choice (the video or the audio file a
 * slot plays) reads from the song's `selected`. It is written back there only when the person made it: a video that was picked (the pick marker the
 * player sets for an explicit choice) and an audio file picked for a slot. What the player fills in by itself (the synced default, the last file
 * loaded) stays in memory. The device-local entries (DEVICE_LOCAL_RE) are kept on this device under a key of their own. Any other entry lives in memory until the page closes. Any other key goes straight to localStorage.
 */
export const keyStorage = {
    getItem(k) {
        const ctx = ctxOfStorageKey(k);
        if (!ctx) return localStorage.getItem(k);
        if (ctx.session.has(k)) return ctx.session.get(k);
        if (DEVICE_LOCAL_RE.test(k)) {
            const own = deviceRead()[k] ?? null;
            const derived = isRecMetaKey(k) ? stemGroupMetas(ctx) : {};
            return Object.keys(derived).length ? JSON.stringify({ ...parseMap(own), ...derived }) : own;   // a stem group's meta comes from its folder, over the device-local entry
        }
        const slot = slotOf(k, ctx);
        if (!slot) return null;
        const m = selectedMedia(ctx, slot.role, slot.kind);
        return m ? (slot.kind === 'youtube' ? m.videoId : m.audioId) : null;
    },
    setItem(k, v) {
        const ctx = ctxOfStorageKey(k);
        if (!ctx) return localStorage.setItem(k, v);
        if (DEVICE_LOCAL_RE.test(k)) {
            ctx.session.delete(k);
            let text = String(v);
            if (isRecMetaKey(k)) {   // what the folder gives is not stored here
                const map = parseMap(text);
                for (const d of Object.keys(stemGroupMetas(ctx))) delete map[d];
                text = Object.keys(map).length ? JSON.stringify(map) : '';
            }
            deviceWrite((all) => { if (text) all[k] = text; else delete all[k]; });
            return;
        }
        ctx.session.set(k, String(v));
        const pick = PICK_RE.exec(k);
        if (pick) {   // the person chose a video: the track set so far is their choice
            const track = ctx.session.get(`yt_track_${pick[1]}_${pick[2]}`);
            if (track) chooseMedia(ctx, pick[2], { kind: 'youtube', videoId: track });
            else if (track === '') chooseMedia(ctx, pick[2], null, 'youtube');
            return;
        }
        const slot = slotOf(k, ctx);
        if (!slot || slot.write === 'never') return;
        if (slot.write === 'if-picked' && !ctx.session.get(`yt_pick_${slot.enc}_${slot.role}`)) return;
        chooseMedia(ctx, slot.role, slot.kind === 'youtube' ? { kind: 'youtube', videoId: String(v) } : { kind: 'local', audioId: String(v) });
    },
    removeItem(k) {
        const ctx = ctxOfStorageKey(k);
        if (!ctx) return localStorage.removeItem(k);
        ctx.session.delete(k);
        if (DEVICE_LOCAL_RE.test(k)) { deviceWrite((all) => { delete all[k]; }); return; }
        const slot = slotOf(k, ctx);
        if (!slot) return;
        ctx.session.set(k, '');   // an empty entry reads as "none", ahead of the song's own choice
        if (slot.write === 'never') return;
        if (slot.write === 'if-picked' && !ctx.session.get(`yt_pick_${slot.enc}_${slot.role}`)) return;
        chooseMedia(ctx, slot.role, null, slot.kind);
    },
};

/** Makes `media` the recording for `role` (a YouTube video not yet in the song is added as a recording), or clears the role. */
function chooseMedia(ctx, role, media, clearKind = null) {
    if (!media) {
        const cur = selectedRecordingId(ctx, role);
        const found = cur && listMedia(ctx).find((o) => o.recordingId === cur && o.media.kind === clearKind);
        if (found) { ctx.selected[role] = null; queueWrite(ctx, () => ctx.lib.setSelected(ctx.path, { role, recordingId: null }), 'choice'); }
        return;
    }
    let found = findMedia(ctx, media);
    if (!found && media.kind === 'youtube') {
        found = { recordingId: `yt-${media.videoId}`, role, media, created: true };
        ctx.created.set(found.recordingId, found);
    }
    if (!found) return;
    ctx.selected[role] = found.recordingId;
    const newRecording = found.created ? { id: found.recordingId, role, sources: [{ type: 'youtube', videoId: media.videoId }] } : null;
    queueWrite(ctx, () => ctx.lib.setSelected(ctx.path, { role, recordingId: found.recordingId, newRecording }), 'choice');
}

export { isLibraryPath };
