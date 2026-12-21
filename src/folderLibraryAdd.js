// folderLibraryAdd.js
// The app's ways of adding music, routed into the folder library through folderLibrary.addMusic (storage/songFolderAdd.js). Each helper returns null where this device keeps no library,
// so the caller keeps its old path. Nothing here writes the old library.
import { getFolderLibrary } from './folderLibraryPath.js';

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The library when the folder library is on, else null. */
export const folderLibraryOn = () => { const lib = getFolderLibrary(); return lib?.enabled ? lib : null; };

/** The song facts the writer takes, from a library-style song description (a MusicBrainz result, a pack's song, the Save to library form). */
export function songMetaOf(s = {}, extra = {}) {
    return {
        title: str(s.title) || 'Untitled', artist: str(s.artist), album: str(s.album),
        isCustom: Boolean(s.isCustom), folderPath: str(s.folderPath), newFolder: Boolean(s.repeatedTitle),
        year: s.year ?? null, trackNumber: s.trackNumber ?? null, length: s.length ?? null, mediumNumber: s.mediumNumber ?? null,
        recordingMbid: str(s.recordingMbid), artistMbid: str(s.artistMbid), albumMbid: str(s.albumMbid || s.releaseGroupId),
        ...extra,
    };
}

/**
 * Saves an open file (a score, or the .mpak it came from) into its song folder. `song` is the song facts (songMetaOf). `tab` carries the tab's details (tuning, string count, label).
 * Returns { ok, path, tabRef (the score's sha256 to open), added } or { ok: false, reason }, or null where this device keeps no library.
 */
export async function saveOpenFileToFolder(file, song, tab = {}) {
    const lib = folderLibraryOn();
    if (!lib) return null;
    const { getOpenedMpak } = await import('./mpak.js');
    const unpacked = getOpenedMpak(file);
    let req, tabRef = null;
    if (unpacked?.packFile) {
        const scores = Array.isArray(unpacked.header?.scores) ? unpacked.header.scores : [];
        const own = unpacked.tabFile === file ? unpacked.score : (unpacked.otherScores || []).find((o) => o?.file === file)?.score;
        tabRef = own?.sha256 || scores[0]?.sha256 || null;
        req = { song, pack: { name: unpacked.packFile.name || `${song.title}.mpak`, data: await bytesOf(unpacked.packFile), scoreHashes: scores.map((x) => x.sha256).filter(Boolean) } };
    } else {
        req = { song, scores: [{ name: file.name, data: await bytesOf(file), label: tab.label || file.tabName || file.name, tuning: tab.tuning || null, stringCount: tab.stringCount || null, hasEmbeddedAudio: tab.hasEmbeddedAudio === true, sourceUrl: file.sourceUrl || null, sourceWebsite: file.sourceWebsite || null }] };
    }
    const out = await lib.addMusic(req);
    if (!out?.ok) return out || { ok: false, reason: 'error' };
    if (!tabRef) tabRef = out.added[0]?.sha256 || out.skipped[0]?.sha256 || out.defaultTab || null;
    return { ok: true, path: out.path, tabRef, created: out.created, added: out.added.length > 0 || Boolean(out.pack?.added) };
}

/**
 * Moves what was added to a loose file while it was open (audio files and stems, videos, sync points) into the song it was
 * saved to. `openKey` is the loose file's song key; `out` is saveOpenFileToFolder's result. A part an existing song already
 * chose a recording for keeps its choice.
 */
export async function carryOpenFileData(openKey, out) {
    const lib = folderLibraryOn();
    if (!lib || !openKey || !out?.path) return;
    const [{ SLOTS }, { slotFileKey }, files, meta, sync, anchors, history] = await Promise.all([
        import('./audioSync/slots.js'), import('./audioSync/slotKeys.js'), import('./audioSync/audioFileStore.js'), import('./audioSync/recordingMeta.js'),
        import('./audioSync/syncStore.js'), import('./audioSync/anchors.js'), import('./audioSync/videoHistory.js'),
    ]);
    const enc = encodeURIComponent(openKey.toLowerCase());
    const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
    const must = (result) => { if (!result?.ok) throw new Error(result?.reason || 'not saved'); return result; };
    const slotOf = (audioId) => SLOTS.find((s) => read(slotFileKey(openKey, s)) === audioId) || null;

    const metas = meta.listRecordingMeta(openKey);
    const linked = await files.listAudioFilesForSong(openKey);
    const recordingOf = new Map();   // media key of the loose file -> recording id in the song
    const inSet = new Set();
    for (const lead of linked.filter((f) => metas[`local_${f.id}`]?.stems)) {
        const stems = [];
        for (const part of metas[`local_${lead.id}`].stems) {
            const file = await files.getAudioFile(part.audioId);
            if (!file) continue;
            inSet.add(part.audioId);
            stems.push({ name: file.name, label: part.label, instrument: part.instrument, data: file.data, provenance: file.provenance });
        }
        recordingOf.set(`local_${lead.id}`, must(await lib.addStems(out.path, { groupName: 'Stems', stems })).recordingId);
    }
    for (const f of linked) {
        if (inSet.has(f.id)) continue;
        const file = await files.getAudioFile(f.id);
        if (!file) continue;
        const role = slotOf(f.id) || 'alternate';
        recordingOf.set(`local_${f.id}`, must(await lib.addAudio(out.path, { name: file.name, data: file.data, role, provenance: file.provenance })).recordingId);
    }

    const video = (videoId, role) => ({ id: `yt-${videoId}`, role, sources: [{ type: 'youtube', videoId }] });
    const choose = async (role, recordingId, newRecording = null) => {
        if (!out.created && lib.getSong(out.path)?.selected?.[role]) return;
        must(await lib.setSelected(out.path, { role, recordingId, newRecording }));
    };
    for (const slot of SLOTS) {
        const audio = recordingOf.get(`local_${read(slotFileKey(openKey, slot))}`);
        const videoId = read(`yt_track_${enc}_${slot}`);
        if (audio && read(`real_audio_source_${enc}_${slot}`) === 'local') await choose(slot, audio);
        else if (videoId) await choose(slot, `yt-${videoId}`, video(videoId, slot));
        else if (audio) await choose(slot, audio);
    }

    if (!out.tabRef) return;
    for (const key of [openKey, anchors.scoreSyncKey(openKey, out.tabRef)]) {
        for (const rec of sync.listOwnRecords(key)) {
            if (!rec.points.length || rec.anchorType === 'unit') continue;
            const isVideo = rec.media.kind === 'youtube';
            const recordingId = isVideo ? `yt-${rec.media.videoId}` : recordingOf.get(sync.mediaKey(rec.media));
            if (!recordingId) continue;
            const known = lib.getSong(out.path)?.recordings.some((r) => r.id === recordingId);
            const role = SLOTS.find((s) => history.listHistory(openKey, s).some((e) => e.videoId === rec.media.videoId)) || 'original';
            const { anchorType, points } = sync.serializeRecord(rec);
            must(await lib.writeMapping(out.path, { scoreSha: out.tabRef, recordingId, anchorType, points, newRecording: isVideo && !known ? video(rec.media.videoId, role) : null }));
        }
    }
}

/**
 * Adds a .mpak file as a song of its own (its song facts from the pack, `extra` overriding them, e.g. the album it was dropped on), kept as it is.
 * Returns the writer's result, or null where this device keeps no library.
 */
export async function addMpakFileAsSong(file, extra = {}) {
    const lib = folderLibraryOn();
    if (!lib) return null;
    const { unpackMpak } = await import('./mpak.js');
    const { header } = await unpackMpak(file);
    const song = songMetaOf({ ...(header.song || {}), ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v != null && v !== '')) });
    return lib.addMusic({ song, pack: { name: file.name, data: await bytesOf(file), scoreHashes: (header.scores || []).map((x) => x.sha256).filter(Boolean) } });
}

/**
 * Adds an album's tracks (already filtered by the caller) as songs with no tab yet: a folder with song.json per track. The tree is read once at the end.
 * Returns the songs in the shape the library lists them ({ id: path, title, ... }), or null where this device keeps no library.
 */
export async function addAlbumToFolder(albumData = {}, tracks = []) {
    const lib = folderLibraryOn();
    if (!lib) return null;
    const paths = [];
    for (const t of tracks) {
        const song = songMetaOf({
            title: t.title, artist: albumData.artist, album: albumData.title,
            year: albumData.year ?? null, trackNumber: t.trackNumber ?? null, length: t.length ?? null, mediumNumber: t.mediumNumber ?? null,
            recordingMbid: t.recordingMbid, artistMbid: albumData.artistMbid, albumMbid: albumData.releaseGroupId || albumData.releaseId,
            repeatedTitle: t.repeatedTitle,
        });
        const out = await lib.addMusic({ song }, { reread: false });
        if (out?.ok) paths.push(out.path);
    }
    await lib.refresh();
    const { folderLibrarySong } = await import('./folderLibrarySongs.js');
    return paths.map((p) => folderLibrarySong(p, lib)).filter(Boolean);
}

/**
 * Adds a PDF as a book of an album (`<Artist>/<Album>/Books/<name>/`); for the Custom Music artist the album is its folder (`Custom Music/[<folder>/]Books/<name>/`).
 * Only a PDF is a book. Returns the writer's result ({ ok, path, created, pdf }) or { ok: false, reason: 'not-a-pdf' }, or null where this device keeps no library.
 */
export async function addBookFile(file, { artistName = '', albumTitle = '', name = '', tuning = null, stringCount = null } = {}) {
    const lib = folderLibraryOn();
    if (!lib) return null;
    if (!/\.pdf$/i.test(file?.name || '')) return { ok: false, reason: 'not-a-pdf' };
    const isCustom = artistName === 'Custom Music';
    const folder = isCustom && albumTitle && albumTitle !== 'Custom Music' ? albumTitle : null;
    return lib.addBook({
        artist: isCustom ? null : artistName, album: isCustom ? null : albumTitle, isCustom, folderPath: folder,
        name: name || file.name.replace(/\.pdf$/i, ''), tuning, stringCount, pdf: { name: file.name, data: await bytesOf(file) },
    });
}

/** The words for a book add that did not happen. */
export const bookAddText = (out) => (out?.reason === 'not-a-pdf' ? 'Only a PDF can be added as a book' : 'Could not add the book');
