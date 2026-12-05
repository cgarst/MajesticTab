// storage/packBackupConversion.js
// Converts a PACK backup (.mtbackup version 3: backup.json plus packs/<packId>.mpak, soundfonts/, classtab/) into the folder library's tree
// (song-folder-layout.md). Independent of the folder-library flag: nothing here runs unless a caller asks, and it only ever writes to the store it
// is given (any store that follows contract.js). The backup is read, never changed or deleted.
//
//   planPackBackupConversion(header, opts)   PURE. The header (parsed backup.json) in, a plan out:
//        { files, songJson, profile, records, songs, conflicts, unmapped, notes, counts }
//        files      every file to copy: { kind: 'pack' | 'soundfont' | 'classtab', archive, to, size, songId? }
//        songJson   song.json to write: { path, doc, songId }
//        profile    { path: 'profile.json', doc } (search providers and the SoundFont list) or null
//        records    planRecordsMigration's plan (setlists, this device's recents, pins incl. Classical, song pins), reused as it is
//   readPackScores(opened, opts)              reads each pack's manifest and score (never audio) for the score hashes the tab entries are checked against
//   runPackBackupConversion(store, plan, source, opts)   writes the plan: create-only, verified, stops at the first failure
//
// The paths come from planLibraryMigration (libraryMigrationPlan.js), fed a synthetic snapshot in which each pack is one stored file and
// the song's only tab; the .mpak is copied byte for byte (never unpacked, nothing added to it). Choices where the plan leaves one (recorded in
// MajesticTab-local/overnight/trial-conversion.md):
//   - an album container (isAlbumTabContainer) becomes a BOOK, by the planner's own rule: `Artist/Album/Books/<tab name>/` holding the PDF as its own file
//     and a book.json (book title, artist, album, and the PDF's label under its sha256). The PDF is taken out of the pack's own score entry, byte for byte,
//     and its sha256 must equal the one the pack records. The container's pack itself is NOT copied. A container tab that is not a PDF becomes a loose file at
//     album level, as the planner places it. Containers need `packScores` (their score list comes from the manifest).
//   - a song whose tabs are all page ranges (isAlbumRange) of a container's PDF is a SLICE: a child folder of that book with its own song.json (artist and album,
//     the range under the PDF's sha256, its recordings). Its own pack repeats the whole PDF and is not copied. Recents and setlist entries of it point at the slice.
//   - recordings in a pack the tree does not copy (a slice's pack, a container's pack) are attached to their song: audio files streamed out of the pack
//     (sha256 checked, create-only) into the song folder, the recording entries in song.json `recordings` with the file path made folder-relative, and pack sync
//     files as song-level sync/ files named in song.json `sync`. A container's recordings go to the song with the same title, artist and album, and are skipped
//     (reported in `alreadyThere`) when that song's own pack holds the same audio hash or video, unless `attachDuplicates`; with no such song they are `parked`.
//   - a song with no file gets its title, artist and album written to song.json (it says what it is; the merged view then does not call it empty).
//   - every song gets a song.json when it has a pack and something the pack cannot say (year, MusicBrainz ids, pin, real names, tab details),
//     and a song with no pack always gets one (a folder exists only while a file is in it), holding what the record knew.
//   - song.json `tabs` carries a tab's details only when the tab's sha256 is a score of the song's pack (otherwise it would be an orphan entry): checked
//     against the pack's own manifest. Without `packScores` no tab entry is written.
//   - SoundFonts go to `_library/soundfonts/<id>.<ext>` with `<id>.json` (name, size, date), where the folder library syncs them (librarySettings.js);
//     classtab/<id> keeps the old store layout (the file is named by the id).
//   - the search providers and their deleted markers, the only setting that syncs, go to `_library/settings/search-providers.json`; the other
//     settings are device-local. Nothing is written to profile.json, which belongs to the old layout.
// Not carried (no place for it in the tree): collections, a cover link that is not the Cover Art Archive's (one that is becomes the song's MusicBrainz id, which the cover is shown from), addedAt and lastOpenedAt, per-song tunings lists. The counts are in `notes`.
import { openMpak, readDirectory, readEntry } from '../mpak/core/index.js';
import { flattenStemLayer } from '../mpak/stemLayer.js';
import { checkStorePath, ConflictError, writeChunks } from './contract.js';
import { createSha256 } from './sha256Stream.js';
import { tee, hashChunks, hashStored, chunksOf } from './streamFiles.js';
import { planLibraryMigration } from './libraryMigrationPlan.js';
import { planRecordsMigration, runRecordsMigration } from './libraryRecordsMigration.js';
import { newSongJson, serializeSongJson } from './songJson.js';
import { newBookJson, serializeBookJson } from './bookJson.js';
import { PROVIDERS_PATH, serializeProviders, newProviders, fontFilePath, fontMetaPath, serializeFontMeta } from './librarySettings.js';
import { cleanLayoutName, uniqueName, foldName } from './layoutNames.js';
import { STEMS_FILE, newStemsJson, serializeStemsJson } from './stemsJson.js';
import { stemGroupId } from './songFolderMerge.js';

const asArray = (v) => (Array.isArray(v) ? v : []);
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const text = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;
const enc = new TextEncoder();
/** The settings a sync carries that still live in profile.json (pins go to `_library/pins`, per-song data is in the packs). */
export const PROFILE_SETTING_KEYS = Object.freeze(['majestictab_tab_sources', 'majestictab_tab_sources_deleted']);

/** The default record time: when the backup was made, so planning the same backup twice gives the same files (a re-run finds them equal). */
function timeOf(header) {
    const t = Date.parse(header?.exportedAt);
    return Number.isFinite(t) ? t : (typeof header?.library?.updatedAt === 'number' ? header.library.updatedAt : 0);
}

/** The id a pack is filed under: the song's `packId`, else its own id. */
const packKey = (p) => p.packId;

/**
 * Plans the conversion. Pure: the header is never changed, nothing is read or written.
 * @param header  parsed backup.json ({ library, profile, packs, soundFonts, classtab })
 * @param o.deviceId   the device the recents belong to (without it recents are reported, not planned)
 * @param o.now        time used for the new records (default: the backup's own time, so a second plan of the same backup is identical)
 * @param o.has        (archivePath) => boolean: whether the archive holds that entry (entries it lacks are listed as unmapped, not copied)
 * @param o.packScores Map packId -> info from readPackScores; without it no tab details are written and containers and slices are not converted
 * @param o.attachDuplicates attach a container's recording even when the target song's own pack already holds the same audio (default: skipped and reported, since it would only copy the same bytes twice)
 */
/** A book's title: the container's, except for a Custom Music container (title, artist and album all "Custom Music"), which says nothing about the book: then the PDF's name. */
export function bookTitleOf(container, tab) {
    const title = text(container?.title), label = text(tab?.name).replace(/\.[A-Za-z0-9]{1,8}$/, '');
    const generic = title && title === text(container?.artist) && title === 'Custom Music';
    return (generic ? label : '') || title || label;
}

/**
 * How the old library stored a song, judged from its own record (the snapshot carries the live records; the old stores keep no pack as such: a pack is built from the stored files when one is needed).
 * A tab with an `origin` came from a pack import (SPEC 6.4): 'pack'. Tabs with no pack id and no tab naming a pack: 'loose' (files the person opened or downloaded). Anything else, such as a song that
 * carries a pack id but no origin, cannot be told: 'ambiguous'. Returns { kind, why }. Pure; the rule that USES it is the planner's `packRule` parameter, and none is built in.
 */
export function packSignal(song) {
    const tabs = asArray(song?.tabOptions);
    if (tabs.some((t) => typeof t?.origin === 'string' && t.origin)) return { kind: 'pack', why: 'a tab records the pack it came from' };
    if (!tabs.length) return { kind: 'loose', why: 'it has no tab' };
    if (!song?.packId) return { kind: 'loose', why: 'it has no pack id and no tab names a pack' };
    return { kind: 'ambiguous', why: 'it has a pack id but no tab names a pack' };
}

/**
 * @param o.packRule  how a song that has a pack is stored: 'pack' (the default: the .mpak is copied byte for byte), 'loose' (its score files, audio and mappings are taken out of the pack and stored as
 *                    loose files, recordings in song.json, mappings in sync/), 'signals' (by packSignal: a song of kind 'ambiguous' takes `o.ambiguous`, 'pack' unless told otherwise), or a function
 *                    (song, signal) => 'pack' | 'loose'. Every song's decision and why is returned in `plan.rule.songs`, so a dry run can list them.
 * @param o.extraRecordings  Map songId -> { archive, info } (or a list of them) for a song that has recordings but no pack (the live reader: audio or videos of a song with no tab file),
 *                    or a song stored as loose files whose pack lacks them (local audio of a song kept in the cloud); they are
 *                    attached to its folder like a slice's (audio files, song.json recordings), never dropped.
 */
export function planPackBackupConversion(header, { deviceId = null, now = timeOf(header), has = () => true, packScores = null, attachDuplicates = false, packRule = 'pack', ambiguous = 'pack', extraRecordings = null } = {}) {
    const library = isObj(header?.library) ? header.library : {};
    const songs = asArray(library.songs).filter((s) => isObj(s) && s.id != null);
    const packs = asArray(header?.packs).filter((p) => isObj(p) && typeof p.path === 'string');
    const unmapped = [], notes = [], conflicts = [];

    // pack <-> song: the pack's own songId, else a song whose packId or id is the pack id
    const bySongId = new Map(songs.map((s) => [s.id, s]));
    const byPackId = new Map();
    for (const s of songs) { byPackId.set(s.packId ?? s.id, s); if (!byPackId.has(s.id)) byPackId.set(s.id, s); }
    const packOf = new Map();       // song id -> pack entry
    for (const p of packs) {
        const song = (p.songId != null && bySongId.get(p.songId)) || byPackId.get(packKey(p));
        if (!song) { unmapped.push({ kind: 'pack-without-song', packId: p.packId, path: p.path }); continue; }
        if (packOf.has(song.id)) { unmapped.push({ kind: 'second-pack-for-song', packId: p.packId, songId: song.id }); continue; }
        if (!has(p.path)) { unmapped.push({ kind: 'pack-missing-from-archive', packId: p.packId, path: p.path }); continue; }
        packOf.set(song.id, p);
    }

    // the synthetic snapshot for the existing planner: one stored file per pack, the pack as the song's only tab; a container is a book whose PDFs come out of
    // its pack; a song whose tabs are all page ranges of a container's PDF is a slice of that book (its own pack, which holds the whole PDF again, is not copied)
    const looseSet = new Set(), ruleSongs = [];
    const storedFiles = [], synth = [], fromPack = new Map(), parked = [], sliceOf = new Map(), bookStoredBySha = new Map(), containerOfBook = new Map();
    const stemOf = (s) => cleanLayoutName(text(s.title) || 'Untitled Song', { kind: 'folder', fallback: 'Untitled Song', maxChars: 80 });
    const shaOf = (t) => (typeof t?.sha256 === 'string' && HEX64.test(t.sha256) ? t.sha256.toLowerCase() : null);
    for (const s of songs) {
        if (!s.isAlbumTabContainer) continue;
        const p = packOf.get(s.id);
        const stem = stemOf(s);
        // a container is a book: each tab is a file taken out of its pack's score entry (the pack itself is not copied)
        const copy = { ...s, tabOptions: [] };
        const info = p ? packScores?.get(p.packId) : null;
        if (p && !info) unmapped.push({ kind: 'container-needs-pack-scores', songId: s.id, packId: p.packId });
        else if (p && info.error) unmapped.push({ kind: 'container-pack-unreadable', songId: s.id, packId: p.packId, reason: info.error });
        else if (p) {
            for (const t of asArray(s.tabOptions)) {
                const sha = shaOf(t);
                const sc = sha ? info.scores.find((x) => x.sha256 === sha) : null;
                if (!sc) { unmapped.push({ kind: 'container-tab-not-in-pack', songId: s.id, tabId: t?.id ?? null, name: text(t?.name) }); continue; }
                const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(text(sc.path)) || [])[1] || text(sc.format) || 'pdf';
                const name = /\.[A-Za-z0-9]{1,8}$/.test(text(t.name)) ? text(t.name) : `${text(t.name) || stem}.${ext.toLowerCase()}`;
                const id = `pack-score:${p.packId}:${sc.sha256}`;
                storedFiles.push({ id, name, size: sc.size ?? 0, type: 'application/octet-stream' });
                fromPack.set(id, { archive: p.path, entry: sc.path, size: sc.size ?? 0, sha256: sc.sha256, packId: p.packId });
                if (!bookStoredBySha.has(sc.sha256)) { bookStoredBySha.set(sc.sha256, id); containerOfBook.set(id, s); }
                copy.tabOptions.push({ ...t, fileStoreId: id, name, fileType: ext.toLowerCase() });
            }
        }
        synth.push(copy);
    }
    for (const s of songs) {
        if (s.isAlbumTabContainer) continue;
        const p = packOf.get(s.id);
        const stem = stemOf(s);
        const tabs = asArray(s.tabOptions);
        const books = new Set(tabs.map((t) => (t?.isAlbumRange && shaOf(t) ? bookStoredBySha.get(shaOf(t)) : null)));
        if (tabs.length && books.size === 1 && !books.has(null) && !books.has(undefined)) {
            // a slice: every tab is a page range of one container PDF
            const bookId = [...books][0];
            sliceOf.set(s.id, bookId);
            synth.push({ ...s, album: text(s.album) || text(containerOfBook.get(bookId)?.album), tabOptions: tabs.map((t) => ({ ...t, fileStoreId: bookId, isAlbumRange: true })) });
            continue;
        }
        const copy = { ...s, tabOptions: [] };
        const sig = packSignal(s);
        const decision = !p ? null : typeof packRule === 'function' ? (packRule(s, sig) === 'loose' ? 'loose' : 'pack') : packRule === 'loose' ? 'loose' : packRule === 'signals' ? ((sig.kind === 'ambiguous' ? ambiguous : sig.kind) === 'loose' ? 'loose' : 'pack') : 'pack';
        const sinfo = p ? packScores?.get(p.packId) : null;
        let made = decision;
        if (decision === 'loose' && (!sinfo || sinfo.error || !sinfo.scores.length)) { made = 'pack'; unmapped.push({ kind: 'loose-needs-readable-pack', songId: s.id, packId: p.packId }); }
        if (p) ruleSongs.push({ songId: s.id, title: text(s.title), artist: text(s.artist), signal: sig.kind, why: sig.why, decision: made });
        if (p && made === 'loose') {
            // stored as loose files: each score of the pack becomes a file (named by its tab, else by its pack path), taken out of the pack's own entry and checked against the hash the pack records
            looseSet.add(s.id);
            const seen = new Map();
            const take = (sc, tab) => {
                const key = sc.sha256 || sc.path;
                if (seen.has(key)) return seen.get(key);
                const ext = ((/\.([A-Za-z0-9]{1,8})$/.exec(text(sc.path)) || [])[1] || text(sc.format) || 'bin').toLowerCase();
                const named = text(tab?.name);
                const name = /\.[A-Za-z0-9]{1,8}$/.test(named) ? named : `${named || text(sc.path).split('/').pop().replace(/\.[A-Za-z0-9]{1,8}$/, '') || stem}.${ext}`;
                const id = `pack-score:${p.packId}:${key}`;
                storedFiles.push({ id, name, size: sc.size ?? 0, type: 'application/octet-stream' });
                fromPack.set(id, { kind: 'loose-score', archive: p.path, entry: sc.path, size: sc.size ?? 0, sha256: sc.sha256, packId: p.packId });
                seen.set(key, { id, name, ext });
                return seen.get(key);
            };
            for (const t of tabs) {
                const h = shaOf(t);
                const sc = h ? sinfo.scores.find((x) => x.sha256 === h) : null;
                if (!sc) { unmapped.push({ kind: 'loose-tab-not-in-pack', songId: s.id, tabId: t?.id ?? null, name: text(t?.name) }); continue; }
                const f = take(sc, t);
                if (!copy.tabOptions.some((x) => x.fileStoreId === f.id)) copy.tabOptions.push({ ...t, fileStoreId: f.id, name: f.name, fileType: f.ext });
            }
            for (const sc of sinfo.scores) if (!seen.has(sc.sha256 || sc.path)) { const f = take(sc, null); copy.tabOptions.push({ id: `tab:${f.id}`, fileStoreId: f.id, name: f.name, fileType: f.ext, providerId: 'pack' }); }
        } else if (p) {
            const id = `pack:${p.packId}`;
            storedFiles.push({ id, name: `${stem}.mpak`, size: p.size ?? 0, type: 'application/x-mpak' });
            copy.tabOptions = [{ id: `tab:${id}`, fileStoreId: id, name: `${stem}.mpak`, fileType: 'mpak', providerId: 'pack' }];
        }
        synth.push(copy);
    }
    const migration = planLibraryMigration({ songs: synth, storedFiles, setlists: asArray(library.setlists), recents: asArray(library.recents) });
    for (const c of migration.conflicts) conflicts.push(c);
    for (const u of migration.unmapped) unmapped.push(u);
    const containers = songs.filter((s) => s.isAlbumTabContainer);
    if (containers.length) notes.push(`${containers.length} album container(s) become books: their PDFs are taken out of the pack's own score entries and the container packs are not copied`);
    if (sliceOf.size) notes.push(`${sliceOf.size} song(s) whose tabs are page ranges of a container's PDF become slices (a folder under the book with its own song.json); their own packs, which repeat the whole PDF, are not copied`);

    // Recordings that live in a pack the tree does not copy (a slice's own pack, a container's pack) go to the song they belong to. A container's recording goes to
    // the song with the same title, artist and album, and is skipped when that song's own pack already holds the same source (same audio hash or video).
    const keyOfSource = (x) => (x?.type === 'youtube' && x.videoId ? `yt:${x.videoId}` : x?.sha256 ? `a:${String(x.sha256).toLowerCase()}` : x?.type === 'url' && x.url ? `url:${x.url}` : null);
    const sourcesOf = (rec) => [...asArray(rec.sources), ...asArray(rec.stems).flatMap((st) => asArray(st?.sources))];
    const keysOf = (rec) => sourcesOf(rec).map(keyOfSource).filter(Boolean);
    const identityOf = (x) => [x.title, x.artist, x.album].map((v) => foldName(text(v).trim())).join('\u0001');
    const attach = new Map(), alreadyThere = [];
    const attachTo = (songId, item) => { if (!attach.has(songId)) attach.set(songId, []); attach.get(songId).push(item); };
    for (const s of songs) {
        const p = packOf.get(s.id);
        const info = p ? packScores?.get(p.packId) : null;
        if (sliceOf.has(s.id)) {
            if (!info || info.error) { unmapped.push({ kind: 'slice-pack-unreadable', songId: s.id }); continue; }
            for (const rec of info.manifestRecordings) attachTo(s.id, { rec, info, archive: p.path, from: text(s.title), own: true });
        } else if (!p && extraRecordings?.has(s.id)) {
            for (const x of [].concat(extraRecordings.get(s.id))) for (const rec of x.info.manifestRecordings) attachTo(s.id, { rec, info: x.info, archive: x.archive, from: text(s.title), own: true });
        } else if (looseSet.has(s.id)) {
            // a song stored as loose files keeps every recording of its pack: audio as files beside the score, the recording entries in song.json, the mappings in sync/
            for (const rec of info.manifestRecordings) attachTo(s.id, { rec, info, archive: p.path, from: text(s.title), own: true });
            // and recordings found beside it that its pack does not hold (the live reader: local audio of a song whose pack is in the cloud)
            if (extraRecordings?.has(s.id)) for (const x of [].concat(extraRecordings.get(s.id))) for (const rec of x.info.manifestRecordings) attachTo(s.id, { rec, info: x.info, archive: x.archive, from: text(s.title) });
        } else if (s.isAlbumTabContainer && info && !info.error && info.recordings.count) {
            const target = songs.find((x) => !x.isAlbumTabContainer && !sliceOf.has(x.id) && identityOf(x) === identityOf(s));
            const own = target ? packScores?.get(packOf.get(target.id)?.packId) : null;
            const have = new Set(own && !own.error ? own.manifestRecordings.flatMap(keysOf) : []);
            const left = [];
            for (const rec of info.manifestRecordings) {
                const keys = keysOf(rec);
                if (target && !attachDuplicates && keys.length && keys.every((k) => have.has(k))) alreadyThere.push({ from: text(s.title), to: text(target.title), recording: rec.id, files: sourcesOf(rec).filter((x) => x.type === 'file').length, bytes: sourcesOf(rec).reduce((n, x) => n + (Number(x.size) || 0), 0) });
                else left.push(rec);
            }
            if (target) for (const rec of left) attachTo(target.id, { rec, info, archive: p.path, from: text(s.title) });
            else if (left.length) parked.push({ kind: 'container-pack-data', songId: s.id, packId: p.packId, title: text(s.title), recordings: left.length, audioFiles: left.reduce((n, r) => n + sourcesOf(r).filter((x) => x.type === 'file').length, 0), audioBytes: left.reduce((n, r) => n + sourcesOf(r).reduce((m, x) => m + (Number(x.size) || 0), 0), 0), syncFiles: left.reduce((n, r) => n + Object.keys(isObj(r.sync) ? r.sync : {}).length, 0), otherScores: 0, packBytes: p.size ?? 0 , items: left.map((r) => ({ id: r.id, label: text(r.label), files: sourcesOf(r).filter((x) => x.type === 'file').map((x) => ({ name: text(x.path).split('/').pop(), size: Number(x.size) || 0 })), videos: sourcesOf(r).filter((x) => x.type === 'youtube').length })) });
        }
    }
    for (const k of parked) notes.push(`the pack of container "${k.title}" holds ${k.recordings} recording(s) (${k.audioFiles} audio file(s), ${(k.audioBytes / 1e6).toFixed(1)} MB) with no song of the same title, artist and album to attach them to; they are NOT in the tree (they stay in the backup)`);
    if (alreadyThere.length) notes.push(`${alreadyThere.length} recording(s) of container pack(s) are already in the matching song's own pack (same audio hash or video), so they were not copied again`);

    // files
    const files = [];
    const packById = new Map(packs.map((p) => [`pack:${p.packId}`, p]));
    const placedPacks = new Set();
    for (const m of migration.moves) {
        const p = packById.get(m.fromId);
        const x = fromPack.get(m.fromId);
        if (p) { files.push({ kind: 'pack', archive: p.path, to: m.to, size: p.size ?? 0, ...(p.estimate ? { estimate: p.estimate } : {}), songId: m.songId }); placedPacks.add(p.packId); }
        else if (x) { files.push({ kind: x.kind || (m.role === 'book-pdf' ? 'book-pdf' : 'album-file'), archive: x.archive, entry: x.entry, to: m.to, size: x.size, sha256: x.sha256, songId: m.songId }); placedPacks.add(x.packId); }
    }
    for (const p of packOf.values()) if (!placedPacks.has(p.packId) && !songs.some((x) => (x.isAlbumTabContainer || sliceOf.has(x.id)) && packOf.get(x.id) === p)) unmapped.push({ kind: 'pack-not-placed', packId: p.packId, path: p.path });
    const used = new Set(files.map((f) => f.to.toLowerCase()));
    const fontMetas = [];
    for (const [kind, dir, list] of [['soundfont', 'soundfonts', header?.soundFonts], ['classtab', 'classtab', header?.classtab]]) {
        for (const e of asArray(list)) {
            const id = text(e?.id);
            const to = kind === 'soundfont' ? fontFilePath(id, e?.name) : `${dir}/${id}`;
            let bad = null;
            if (!id || id.includes('/')) bad = 'bad-id'; else { try { checkStorePath(to); } catch { bad = 'path-invalid'; } }
            if (bad) { unmapped.push({ kind: `${kind}-${bad}`, id }); continue; }
            if (!has(e.path)) { unmapped.push({ kind: `${kind}-missing-from-archive`, id, path: e.path }); continue; }
            if (used.has(to.toLowerCase())) { unmapped.push({ kind: `${kind}-name-clash`, id }); continue; }
            used.add(to.toLowerCase());
            files.push({ kind, archive: e.path, to, size: e.size ?? 0 });
            if (kind === 'soundfont') fontMetas.push({ path: fontMetaPath(id), content: serializeFontMeta({ id, name: e.name, size: e.size, addedAt: e.addedAt }) });
        }
    }

    // attached recordings: audio files taken out of the pack (streamed, hash-checked), the recording entries for song.json, and sync files
    const attachedDocs = new Map(), textFiles = [];
    let attachedRecordings = 0, attachedBytes = 0;
    for (const [songId, items] of attach) {
        const entry = migration.songs.find((x) => x.songId === songId && (x.kind === 'song' || x.kind === 'slice') && !x.invalid);
        if (!entry) { unmapped.push({ kind: 'recordings-song-not-placed', songId, count: items.length }); continue; }
        const taken = new Set(['song.json', 'book.json', 'sync']);
        for (const f of files) if (f.to.startsWith(`${entry.path}/`)) taken.add(foldName(f.to.slice(entry.path.length + 1).split('/')[0]));
        const docPart = { recordings: [], sync: [], selected: null };
        const ids = new Set(), names = new Map();
        // The stems of one pack (two or more `stem` recordings with a file) are one stem set: in the tree that is a stem group folder with stems.json (stemsJson.js),
        // which the merge reads as one recording `sg-<folder>`. Its mapping is the lead's (the stem with a sync of its own; the others name it in syncFrom).
        const bySet = new Map();
        for (const it of items) if (it.rec?.role === 'stem' && asArray(it.rec.sources).some((x) => isObj(x) && x.type === 'file' && typeof x.path === 'string')) (bySet.get(it.archive) || bySet.set(it.archive, []).get(it.archive)).push(it);
        const sets = [];
        for (const list of bySet.values()) {
            if (list.length < 2) continue;
            const dir = uniqueName('Stems', taken, { kind: 'folder' });
            taken.add(foldName(dir));
            sets.push({ list, dir, id: stemGroupId(dir), memberIds: new Set(list.map((x) => text(x.rec.id))) });
        }
        const inSet = new Set(sets.flatMap((g) => g.list));
        const setOf = (archive, recId) => sets.find((g) => g.list[0].archive === archive && g.memberIds.has(recId)) || null;
        const outIds = new Map();   // archive \n pack recording id -> its id in song.json
        for (const it of items) {
            if (inSet.has(it)) continue;
            const { rec, info, archive } = it;
            const out = JSON.parse(JSON.stringify(rec));
            delete out.sync;
            const toSet = typeof out.syncFrom === 'string' ? setOf(archive, out.syncFrom) : null;
            if (toSet) out.syncFrom = toSet.id;   // a recording that shared a stem's mapping shares the set's
            let id = text(out.id) || 'recording';
            while (ids.has(id)) id += '-2';
            ids.add(id); out.id = id;
            outIds.set(`${archive}\n${text(rec.id)}`, id);
            const fix = (list) => {
                for (const src of asArray(list)) {
                    if (!isObj(src) || src.type !== 'file' || typeof src.path !== 'string') continue;
                    let name = names.get(src.path);
                    if (!name) {
                        name = cleanLayoutName(src.path.split('/').pop(), { kind: 'file', fallback: 'audio' });
                        if (taken.has(foldName(name))) name = uniqueName(name, taken, { kind: 'file' });
                        taken.add(foldName(name)); names.set(src.path, name);
                        const sha = typeof src.sha256 === 'string' && HEX64.test(src.sha256) ? src.sha256.toLowerCase() : undefined;
                        files.push({ kind: 'recording-audio', archive, entry: src.path, to: `${entry.path}/${name}`, size: Number(src.size) || 0, ...(sha ? { sha256: sha } : {}), songId });
                        attachedBytes += Number(src.size) || 0;
                    }
                    src.path = name;
                }
            };
            fix(out.sources);
            for (const st of asArray(out.stems)) fix(st?.sources);
            docPart.recordings.push(out);
            attachedRecordings++;
            for (const [scoreId, spath] of Object.entries(isObj(rec.sync) ? rec.sync : {})) {
                const txt = info.syncText?.[spath];
                const score = info.scores.find((x) => x.id === scoreId)?.sha256 ?? null;
                if (txt === undefined || !score) { unmapped.push({ kind: 'sync-file-unreadable', songId, recording: rec.id, file: spath }); continue; }
                const file = `sync/${cleanLayoutName(id, { kind: 'file', fallback: 'recording' })}.${cleanLayoutName(scoreId, { kind: 'file', fallback: 'score' })}.json`;
                textFiles.push({ path: `${entry.path}/${file}`, content: txt, songId });
                docPart.sync.push({ recording: id, score, file });
            }
        }
        for (const g of sets) {
            const archive = g.list[0].archive, info = g.list[0].info;
            const inDir = new Set([foldName(STEMS_FILE)]);
            const stems = [];
            for (const { rec } of g.list) {
                const src = asArray(rec.sources).find((x) => isObj(x) && x.type === 'file' && typeof x.path === 'string');
                let name = cleanLayoutName(src.path.split('/').pop(), { kind: 'file', fallback: 'stem' });
                if (inDir.has(foldName(name))) name = uniqueName(name, inDir, { kind: 'file' });
                inDir.add(foldName(name));
                const sha = typeof src.sha256 === 'string' && HEX64.test(src.sha256) ? src.sha256.toLowerCase() : undefined;
                const size = Number(src.size) || 0;
                files.push({ kind: 'recording-audio', archive, entry: src.path, to: `${entry.path}/${g.dir}/${name}`, size, ...(sha ? { sha256: sha } : {}), songId });
                attachedBytes += size;
                const instrument = isObj(rec.stem) && typeof rec.stem.instrument === 'string' && rec.stem.instrument ? rec.stem.instrument : 'other';
                stems.push({ file: name, name: text(rec.label) || name.replace(/\.[^.]+$/, ''), instrument, ...(sha ? { sha256: sha } : {}), ...(src.size !== undefined ? { size } : {}) });
            }
            const mixRec = g.list.map((x) => x.rec.stemOf).find((v) => typeof v === 'string' && v);
            const mix = mixRec ? outIds.get(`${archive}\n${mixRec}`) : null;
            textFiles.push({ path: `${entry.path}/${g.dir}/${STEMS_FILE}`, content: serializeStemsJson({ ...newStemsJson(), ...(mix ? { mix } : {}), stems }), songId });
            const hasSync = (x) => isObj(x.rec.sync) && Object.keys(x.rec.sync).length > 0;
            const lead = g.list.find(hasSync);
            for (const x of g.list) if (x !== lead && hasSync(x)) unmapped.push({ kind: 'stem-sync-not-carried', songId, recording: x.rec.id });
            const syncRec = lead?.rec || (mixRec ? info.manifestRecordings.find((r) => r.id === mixRec && isObj(r.sync) && Object.keys(r.sync).length > 0) : null);
            for (const [scoreId, spath] of Object.entries(syncRec ? syncRec.sync : {})) {
                const txt = info.syncText?.[spath];
                const score = info.scores.find((x) => x.id === scoreId)?.sha256 ?? null;
                let data = null;
                try { data = txt === undefined ? null : JSON.parse(txt); } catch { data = null; }
                if (!isObj(data) || !score) { unmapped.push({ kind: 'sync-file-unreadable', songId, recording: syncRec.id, file: spath }); continue; }
                data.recording = g.id;
                const file = `sync/${g.id}.${cleanLayoutName(scoreId, { kind: 'file', fallback: 'score' })}.json`;
                textFiles.push({ path: `${entry.path}/${file}`, content: `${JSON.stringify(data, null, 2)}\n`, songId });
                docPart.sync.push({ recording: g.id, score, file });
            }
            // the set is what plays as the original when the song's own pack opens with it (its first recording, the default, or a complete-stem mix),
            // or when there is no recording of its own for that
            const opens = g.list.some((x) => {
                if (!x.own) return false;
                const first = x.info.manifestRecordings[0];
                return x.rec === first || (first?.role === 'original' && first?.stemsComplete === true && x.rec.stemOf === first.id);
            });
            if (!docPart.selected && (opens || !docPart.recordings.some((r) => r.role === 'original'))) {
                docPart.selected = g.id;
                // and as the backing, over a backing recording, when it has a guitar part to leave out
                const guitars = stems.filter((x) => x.instrument === 'guitar').length;
                if (guitars && guitars < stems.length && docPart.recordings.some((r) => r.role === 'backing')) docPart.selectedBacking = g.id;
            }
            attachedRecordings++;
        }
        attachedDocs.set(songId, docPart);
    }

    // book.json for each book: the container's title, artist and album, and the PDF's label under its sha256
    const bookJson = [];
    for (const entry of migration.songs) {
        if (entry.kind !== 'book') continue;
        const c = bySongId.get(entry.songId);
        const tab = asArray(c?.tabOptions).find((t) => t?.id === entry.tabId);
        const sha = typeof tab?.sha256 === 'string' && HEX64.test(tab.sha256) ? tab.sha256.toLowerCase() : null;
        const doc = newBookJson();
        doc.book = { title: bookTitleOf(c, tab) };
        if (text(c.artist)) doc.book.artist = text(c.artist);
        if (text(c.album)) doc.book.album = text(c.album);
        if (sha) doc.pdfs[sha] = { label: text(tab.name).replace(/\.[A-Za-z0-9]{1,8}$/, '') };
        bookJson.push({ path: `${entry.path}/book.json`, doc, songId: entry.songId });
    }

    // song.json
    const songJson = [];
    let tabsCarried = 0, tabsDropped = 0, noPackSongs = 0, slices = 0;
    const dropped = { coverUrl: 0 };
    for (const entry of migration.songs) {
        if ((entry.kind !== 'song' && entry.kind !== 'slice') || entry.invalid) continue;
        const s = bySongId.get(entry.songId);
        const isSlice = sliceOf.has(s.id);
        const p = isSlice ? null : packOf.get(s.id) || null;
        const doc = newSongJson();
        const over = { ...entry.overrides };
        if (Number.isInteger(s.year) && s.year >= 1000 && s.year <= 2999) over.year = s.year;
        if (Number.isInteger(s.trackNumber) && s.trackNumber >= 1 && s.trackNumber <= 999) over.trackNumber = s.trackNumber;
        // length (seconds) and disc have a place in song.json since 2026-11-28 (disc 1 is the default and is not written)
        if (Number.isInteger(s.length) && s.length > 0 && s.length <= 86400) over.length = s.length;
        if (Number.isInteger(s.mediumNumber) && s.mediumNumber > 1 && s.mediumNumber <= 99) over.disc = s.mediumNumber;
        const mb = {};
        for (const [k, v] of [['recording', s.recordingMbid], ['artist', s.artistMbid], ['releaseGroup', s.albumMbid]]) if (typeof v === 'string' && UUID.test(v)) mb[k] = v.toLowerCase();
        // The folder library shows a cover from these ids (folderLibraryMusicBrainz.js coverUrlOf), so the old cover link is not kept as such. A Cover Art Archive link names
        // the release group (or release) whose picture the person saw: that id is carried, also where it differs from the album id, so the same picture shows.
        const art = /^https:\/\/coverartarchive\.org\/(release-group|release)\/([0-9a-f-]{36})\//i.exec(text(s.coverUrl));
        if (art && UUID.test(art[2])) mb[art[1] === 'release' ? 'release' : 'releaseGroup'] = art[2].toLowerCase();
        if (Object.keys(mb).length) over.ids = { musicbrainz: mb };
        if (Object.keys(over).length) doc.song = over;
        if (s.pinned === true && !s.isAlbumTabContainer) doc.pinned = true;
        if (s.coverUrl && !art) dropped.coverUrl++;   // only a cover from elsewhere is lost
        const tabs = asArray(s.tabOptions);
        if (isSlice) {
            // a slice's tab is a page range of the book's PDF, keyed by the PDF's sha256 (found in the parent folder by that hash); one range per PDF
            slices++;
            for (const t of tabs) {
                const sha = shaOf(t);
                if (doc.tabs[sha]) { unmapped.push({ kind: 'slice-extra-range', songId: s.id, tabId: t.id ?? null }); continue; }
                const e = {};
                if (t.name) e.label = text(t.name);
                for (const k of ['tuning', 'stringCount', 'startPage', 'endPage', 'sourceUrl', 'sourceWebsite']) if (t[k] != null && t[k] !== '') e[k] = t[k];
                doc.tabs[sha] = e; tabsCarried++;
                if (t.id === s.defaultTabId || !doc.defaultTab) doc.defaultTab = sha;
            }
        } else if (!p) {
            noPackSongs++;
            // a song with no file at all: its facts are written out, so the folder is a song that says what it is (and the merged view does not call it empty)
            const facts = { ...doc.song };
            for (const k of ['title', 'artist', 'album']) if (text(s[k]).trim() && facts[k] === undefined) facts[k] = text(s[k]).trim();
            doc.song = facts;
            if (tabs.length) unmapped.push({ kind: 'tabs-without-pack', songId: s.id, count: tabs.length });
        } else if (packScores) {
            const known = packScores.get(p.packId);
            const hashes = known ? new Set([...(known.hashes || [])].map((h) => String(h).toLowerCase())) : null;
            for (const t of tabs) {
                const sha = typeof t?.sha256 === 'string' && HEX64.test(t.sha256) ? t.sha256.toLowerCase() : null;
                if (!sha || !hashes || !hashes.has(sha)) { tabsDropped++; continue; }
                const e = {};
                if (t.name) e.label = text(t.name);
                for (const k of ['tuning', 'stringCount', 'startPage', 'endPage', 'sourceUrl', 'sourceWebsite']) if (t[k] != null && t[k] !== '') e[k] = t[k];
                doc.tabs[sha] = e;
                tabsCarried++;
                if (t.id === s.defaultTabId) doc.defaultTab = sha;
            }
        } else tabsDropped += tabs.length;
        const att = attachedDocs.get(s.id);
        if (att) {
            doc.recordings.push(...att.recordings); doc.sync.push(...att.sync);
            if (att.selected) doc.selected = { ...(isObj(doc.selected) ? doc.selected : {}), original: att.selected, ...(att.selectedBacking ? { backing: att.selectedBacking } : {}) };
        }
        const hasContent = Object.keys(doc.tabs).length || doc.song || doc.pinned || doc.defaultTab || att;
        if (p && !hasContent) continue;
        songJson.push({ path: `${entry.path}/song.json`, doc, songId: s.id });
    }
    if (!packScores && songs.some((s) => asArray(s.tabOptions).length)) notes.push('no pack scores were read: no tab details were written to song.json');
    if (tabsDropped && packScores) notes.push(`${tabsDropped} tab(s) were not written to song.json because their hash is not a score of the song's pack`);
    for (const [k, n] of Object.entries(dropped)) if (n) notes.push(`${k} is not carried for ${n} song(s) (no place for it in the tree)`);
    if (asArray(library.collections).length) notes.push('collections are not carried (decided: no collections in the tree)');

    // the search providers (the only setting that syncs) and the SoundFont descriptions, in `_library/` (never profile.json)
    const profile = null;
    const rawSettings = isObj(header?.profile?.settings) ? header.profile.settings : {};
    const settings = Object.fromEntries(PROFILE_SETTING_KEYS.filter((k) => rawSettings[k] !== undefined).map((k) => [k, rawSettings[k]]));
    const parseMaybe = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
    if (Object.keys(settings).length) textFiles.push({ path: PROVIDERS_PATH, content: serializeProviders(newProviders(parseMaybe(settings[PROFILE_SETTING_KEYS[0]]), parseMaybe(settings[PROFILE_SETTING_KEYS[1]]))) });
    textFiles.push(...fontMetas);

    // records: setlists, this device's recents, pins (artists, Classical composers and pieces) and song pins, by the existing planner
    const containerIds = new Set(containers.map((c) => c.id));
    const recordsMigration = { ...migration, references: migration.references.filter((r) => !containerIds.has(r.from)), songs: migration.songs.filter((x) => !containerIds.has(x.songId)) };
    const records = planRecordsMigration({ library, migration: recordsMigration, settings: rawSettings, deviceId, now });

    const counts = {
        looseSongs: looseSet.size, looseFiles: files.filter((f) => f.kind === 'loose-score').length,
        songs: migration.songs.filter((s) => s.kind === 'song' && !s.invalid).length, books: bookJson.length, parked: parked.length, slices, attachedRecordings, attachedBytes, alreadyThere: alreadyThere.length,
        songsWithPack: [...packOf.keys()].filter((id) => !containers.some((c) => c.id === id)).length, containers: containers.length, songsWithoutPack: noPackSongs,
        packFiles: files.filter((f) => f.kind === 'pack').length, bookFiles: files.filter((f) => f.kind === 'book-pdf' || f.kind === 'album-file').length, recordingFiles: files.filter((f) => f.kind === 'recording-audio').length, soundfonts: files.filter((f) => f.kind === 'soundfont').length, classtab: files.filter((f) => f.kind === 'classtab').length,
        bytes: files.reduce((n, f) => n + (f.size || f.estimate || 0), 0), songJson: songJson.length, tabsCarried, tabsDropped,
        setlists: records.setlists.length, setlistEntries: records.setlists.reduce((n, l) => n + l.doc.entries.length, 0), recents: records.recents ? records.recents.doc.entries.length : 0,
        pins: records.pins.length, songPins: records.songPins.length, conflicts: conflicts.length, unmapped: unmapped.length,
    };
    const rule = { mode: typeof packRule === 'function' ? 'custom' : packRule, ambiguous, songs: ruleSongs, counts: { pack: ruleSongs.filter((x) => x.decision === 'pack').length, loose: ruleSongs.filter((x) => x.decision === 'loose').length, ambiguous: ruleSongs.filter((x) => x.signal === 'ambiguous').length } };
    return { rule, files, songJson, bookJson, textFiles, parked, alreadyThere, attached: [...attachedDocs].map(([songId, d]) => ({ songId, recordings: d.recordings.length, sync: d.sync.length })), profile, records, songs: migration.songs, references: migration.references, conflicts, unmapped, notes, counts };
}

/**
 * Reads each pack's manifest.json from the archive (no score, no audio, one pack at a time). `opened` is openBackup's result.
 * Resolves a Map packId -> { id, hashes: Set<string> (every score and alternate sha256), scores: [{ id, path, format, size, sha256 }],
 * recordings: { count, files, fileBytes, sync }, manifestRecordings (the manifest's recordings), syncText { path: text } } or { error } for a pack that does not open.
 */
export async function readPackScores(opened, { onProgress = () => {} } = {}) {
    const out = new Map();
    let n = 0;
    const list = asArray(opened?.packs);
    for (const entry of list) {
        onProgress({ phase: 'scores', current: ++n, total: list.length, name: entry.packId });
        try {
            const src = await opened.packSource(entry);
            const dir = await readDirectory(src);
            const e = dir.find((x) => x.name === 'manifest.json');
            if (!e) throw new Error('the pack has no manifest.json');
            const manifest = JSON.parse(new TextDecoder().decode(await readEntry(src, e)));
            const hashes = new Set(), scores = [];
            for (const sc of manifest.scores || []) {
                if (sc.sha256) hashes.add(String(sc.sha256).toLowerCase());
                for (const a of sc.alternates || []) if (a.sha256) hashes.add(String(a.sha256).toLowerCase());
                scores.push({ id: sc.id, path: sc.path, format: sc.format, size: sc.size, sha256: sc.sha256 ? String(sc.sha256).toLowerCase() : null });
            }
            const rec = { count: 0, files: 0, fileBytes: 0, sync: 0 };
            for (const r of manifest.recordings || []) {
                rec.count++;
                for (const src2 of [...asArray(r.sources), ...asArray(r.stems)]) if (src2?.type === 'file' || src2?.path) { rec.files++; rec.fileBytes += Number(src2.size) || 0; }
                rec.sync += Object.keys(isObj(r.sync) ? r.sync : {}).length;
            }
            // the recordings as the manifest has them, and the text of each sync file they name (small JSON), for attaching them to a song
            const syncText = {};
            for (const r of manifest.recordings || []) for (const sp of Object.values(isObj(r.sync) ? r.sync : {})) {
                const se = dir.find((x) => x.name === sp);
                if (se && !(sp in syncText) && se.usize <= (1 << 20)) syncText[sp] = new TextDecoder().decode(await readEntry(src, se));
            }
            out.set(entry.packId, { hashes, id: manifest.id ?? null, scores, recordings: rec, manifestRecordings: flattenStemLayer(JSON.parse(JSON.stringify(manifest.recordings || []))), syncText });
        } catch (err) { out.set(entry.packId, { error: err.message }); }
    }
    return out;
}

/**
 * A conversion source over openBackup's result: `chunks(file)` gives one planned file's bytes as an async iterable of pieces (nothing is held whole). A copied
 * entry is read from the archive with its CRC-32 checked at the end of the stream; a file taken out of a pack (`entry`) is read from that pack's own archive
 * entry the same way. `has(archive)` says whether the archive holds an entry.
 */
export const backupSource = (opened) => ({
    has: (archive) => opened.has(archive),
    chunks: (f) => {
        if (!f.entry) return opened.chunks({ path: f.archive });
        return (async function* () {
            const pack = await openMpak(await opened.packSource({ path: f.archive }));
            yield* chunksOf(pack.stream(f.entry));
        })();
    },
});

const isConflict = (err) => err instanceof ConflictError || /already exists|conflict/i.test(String(err?.message));

/** Copies one planned file: stream the source into the store (hashing on the way), then read the copy back in pieces and compare. */
async function copyOne(store, f, source, { verifyHashMax }) {
    const there = await store.stat(f.to);
    if (there) {
        // Already here: equal (same size and hash as the source, both read in pieces) is "unchanged"; anything else is kept, never replaced
        const src = await hashChunks(source.chunks(f));
        if (f.sha256 && src.sha256 !== f.sha256) return { change: 'failed', size: src.size, reason: 'the bytes in the backup do not match the hash the pack records' };
        const dst = there.size === src.size ? await hashStored(store, f.to) : null;
        return dst && dst.sha256 === src.sha256 ? { change: 'unchanged', size: src.size, sha256: src.sha256 } : { change: 'kept', size: src.size, sha256: src.sha256, reason: 'a different file is already here, so it was not replaced' };
    }
    const h = createSha256(), counter = { size: 0 };
    let written;
    try { written = await writeChunks(store, f.to, tee(source.chunks(f), h, counter), { ifVersion: null }); } catch (err) {
        if (isConflict(err)) return { change: 'kept', reason: 'a file appeared here while converting, so it was not replaced' };
        throw err;
    }
    const want = h.digest(), size = counter.size;
    const undo = async (reason) => {
        // the copy is ours (written with ifVersion null), so removing it cannot take anything the person had
        await store.delete(f.to, { ifVersion: written.version }).catch(() => {});
        return { change: 'failed', size, sha256: want, reason };
    };
    if (f.size && size !== f.size) return undo(`the source is ${size} bytes, the backup says ${f.size}; the copy was removed`);
    if (f.sha256 && want !== f.sha256) return undo('the bytes taken from the pack do not match the hash the pack records; the copy was removed');
    const back = await store.stat(f.to);
    let ok = !!back && back.size === size;
    if (ok && size <= verifyHashMax) { try { ok = (await hashStored(store, f.to)).sha256 === want; } catch { ok = false; } }
    if (!ok) return undo('the copy could not be verified and was removed');
    return { change: 'added', size, sha256: want };
}

async function putText(store, path, content) {
    const dec = new TextDecoder();
    if (await store.stat(path)) return dec.decode(await store.read(path)) === content ? 'unchanged' : 'kept';
    try { await store.write(path, enc.encode(content), { ifVersion: null }); } catch (err) {
        if (!isConflict(err)) throw err;
        return dec.decode(await store.read(path)) === content ? 'unchanged' : 'kept';
    }
    if (dec.decode(await store.read(path)) !== content) { await store.delete(path).catch(() => {}); throw new Error('the written file did not read back the same and was removed'); }
    return 'added';
}

/**
 * Writes the plan to `store`. Create-only (nothing is replaced), verified (size and sha256 of every copied file, text files read back), resumable
 * (a file already there and equal is "unchanged" and is not written again), and streaming: no file is held whole, and it stops at the first failure: that file is put back (removed, it was
 * ours) and the files before it stay, so a second run continues. The source is only read. Order: content, then song.json and profile.json, then `_library/`.
 * @param source  { chunks(file) -> async iterable of Uint8Array }, see backupSource; optionally inCloud(file) and copyInCloud(file) for files copied inside the cloud instead (their results carry `inCloud`)
 * @param o.keepHere  (path, size) -> bool: a file copied inside the cloud that this device keeps is also written here (its result carries `here`); default none
 * @param o.verifyHashMax  bytes up to which a copy is read back and hashed (larger ones by size); default: every file
 * @param o.onProgress  ({ phase, current, total, name })
 * Resolves { ok, stopped: { path, reason } | null, files: [{ path, kind, change, size, sha256?, reason? }], counts, records, bytesWritten }.
 */
export async function runPackBackupConversion(store, plan, source, { verifyHashMax = Infinity, onProgress = () => {}, shouldStop = () => false, keepHere = () => false } = {}) {
    const out = { ok: false, stopped: null, files: [], counts: { added: 0, unchanged: 0, kept: 0, failed: 0, inCloud: 0 }, records: null, bytesWritten: 0, bytesInCloud: 0 };
    const note = (path, kind, r) => {
        out.files.push({ path, kind, ...r }); out.counts[r.change]++;
        if (r.inCloud) { out.counts.inCloud++; out.bytesInCloud += r.size || 0; if (r.hereAdded) out.bytesWritten += r.size || 0; } else if (r.change === 'added') out.bytesWritten += r.size || 0;
    };
    const stop = (path, reason) => { out.stopped = { path, reason }; return out; };
    const total = plan.files.length + asArray(plan.bookJson).length + asArray(plan.textFiles).length + plan.songJson.length + (plan.profile ? 1 : 0);
    let n = 0;
    for (const f of [...plan.files].sort((a, b) => (a.to < b.to ? -1 : 1))) {
        if (shouldStop()) return stop(f.to, 'stopped');
        onProgress({ phase: 'files', current: ++n, total, name: f.to });
        let r;
        // a file of a song kept in the cloud only is copied inside the cloud (conversionLiveSource.js); it is written here too only when this device keeps it
        try {
            checkStorePath(f.to);
            if (source.inCloud?.(f)) {
                r = await source.copyInCloud(f);
                if (r.inCloud && keepHere(f.to, f.size || r.size || 0)) {
                    const h = await copyOne(store, f, source, { verifyHashMax });
                    r = h.change === 'added' || h.change === 'unchanged' ? { ...r, here: true, hereAdded: h.change === 'added' } : { ...h, change: h.change === 'kept' ? 'kept' : 'failed' };
                }
            } else r = await copyOne(store, f, source, { verifyHashMax });
        } catch (err) { r = { change: 'failed', reason: err.message }; }
        note(f.to, f.kind, r);
        if (r.change === 'failed') return stop(f.to, r.reason);
    }
    for (const j of [...asArray(plan.bookJson), ...asArray(plan.textFiles), ...plan.songJson, ...(plan.profile ? [plan.profile] : [])]) {
        if (shouldStop()) return stop(j.path, 'stopped');
        onProgress({ phase: 'song.json', current: ++n, total, name: j.path });
        let r;
        try {
            const content = typeof j.content === 'string' ? j.content : j.path === 'profile.json' ? `${JSON.stringify(j.doc, null, 2)}\n` : j.path.endsWith('/book.json') ? serializeBookJson(j.doc) : serializeSongJson(j.doc);
            const change = await putText(store, j.path, content);
            r = { change, size: content.length, ...(change === 'kept' ? { reason: 'a different file is already here, so it was not replaced' } : {}) };
        } catch (err) { r = { change: 'failed', reason: err.message }; }
        note(j.path, typeof j.content === 'string' ? 'sync' : j.path === 'profile.json' ? 'profile' : j.path.endsWith('/book.json') ? 'book.json' : 'song.json', r);
        if (r.change === 'failed') return stop(j.path, r.reason);
    }
    onProgress({ phase: 'records', current: total, total, name: '_library' });
    out.records = await runRecordsMigration(store, plan.records);
    if (!out.records.verified) return stop('_library', `records: ${out.records.failed.length} failed, ${out.records.mismatches.length} differ, ${out.records.unreadable.length} unreadable`);
    out.ok = out.counts.kept === 0;
    return out;
}

/** The dry-run lines of a plan: counts and plain sentences. Pure. */
export function describePackConversion(plan) {
    const c = plan.counts;
    const lines = [
        `${c.songs} songs would get a folder: ${c.songsWithPack} with their pack, ${c.slices} slices of books and ${c.songsWithoutPack} with a song.json only. ${c.containers} album container(s) become ${c.books} book(s) with ${c.bookFiles} file(s) taken out of their packs.`,
        `${c.packFiles} packs, ${c.soundfonts} SoundFonts and ${c.classtab} Classical archive(s) would be copied (${(c.bytes / 1e9).toFixed(2)} GB), byte for byte.`,
        `${c.songJson} song.json files, ${c.setlists} setlists with ${c.setlistEntries} entries, ${c.recents} recents, ${c.pins} pins and ${c.songPins} pinned songs.`,
    ];
    for (const k of plan.conflicts) lines.push(k.kind === 'same-folder' ? `Two records share the folder ${k.path.replace(/ \(\d+\)$/, '')}; the later one becomes ${k.path}. Nothing is merged.` : `Folder spellings ${k.used} and ${k.other} differ only in case; both use ${k.used}.`);
    if (plan.unmapped.length) lines.push(`${plan.unmapped.length} item(s) could not be placed.`);
    for (const n of plan.notes) lines.push(n);
    return { counts: c, lines };
}
