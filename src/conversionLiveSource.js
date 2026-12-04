// conversionLiveSource.js
// The conversion's source: a READ-ONLY reader over the old library's live stores (plan stage 6). It is what the converter reads instead of a backup file:
//   library records    library_songs, library_recents (read without the purge getRecents does by default), library_setlists
//   stored files       stored_files, as they are stored (the score of every tab, never converted)
//   audio              majestictab_audio: every file is assigned to its song by the keys the file itself records (songKeys) and the song's own keys and attachments,
//                      so nothing depends on the player's slot choices (the backup builder drops files it cannot reach that way; see stage6.md)
//   mappings           majestictab_syncpoints, through buildMpak's describe mode (which also reads the recording labels, roles, stems and videos)
//   SoundFonts, Classical tab archive, the settings a sync carries
// Nothing here writes: buildMpak runs with { readOnly, describe }, recents are read with { purge: false }, and the tests check the stores by hash before and after.
// Songs kept in the cloud only (the old library's online-only sync gave their files up to the cloud copy: tabs with no file here): with `cloud` ({ remote, location },
// this device's sync location), each one's pack is read from the old cloud layout (packs/<id>/: the manifest and the small mapping files, never audio) and planned
// as loose files (decided 2026-11-29, "migrate in the cloud"): its mappings come to this device, and each score and recording is copied inside the cloud to the
// song's new folder (`source.inCloud` / `copyInCloud`, used by the executor) and stays there, marked cloud-only, unless this device keeps it (then it comes here too). Without a reachable cloud they are counted
// (`cloudSongs.unreachable`) so the dry run can refuse, never converted as empty descriptions.
//
// openLiveLibrary(deps) returns an "opened" shape the planner and the executor already know (packBackupConversion.js):
//   header       a backup.json-shaped header built from the live records (format 3), with one virtual pack per song that has a stored tab file
//   packScores   the per-pack facts the planner reads (scores with their sha256, the manifest's recordings, the text of each mapping file)
//   extraRecordings  songs with recordings but no tab file
//   source       { has, chunks(file) }: bytes of one planned file, read from the live store when it is written (a stored file, one audio file, a whole pack
//                assembled from them, a SoundFont); nothing is held for the whole library
//   audit        { audioTotal, placed, unplaced: [{ id, name, size, songKeys }], shared }: every audio file in the store and the song(s) it goes to
// `deps` are the store functions (injected so the tests run on fakes); `defaultLiveDeps()` gives the app's own.
import { SLOTS } from './audioSync/slots.js';
import { toLibraryDoc, toProfileDoc } from './storage/libraryDocs.js';
import { BACKUP_FORMAT, BACKUP_VERSION, blobSource } from './storage/mtbackup.js';
import { buildMpak as coreBuildMpak, sha256 } from './mpak/core/index.js';

const CHUNK = 1 << 20;
const asArray = (v) => (Array.isArray(v) ? v : []);
const lower = (k) => String(k || '').toLowerCase();
const toBytes = (data) => (data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null);
async function* slices(bytes) { for (let at = 0; at < bytes.length; at += CHUNK) yield bytes.subarray(at, Math.min(bytes.length, at + CHUNK)); }
async function* blobSlices(blob) { for (let at = 0; at < blob.size; at += CHUNK) yield new Uint8Array(await blob.slice(at, Math.min(blob.size, at + CHUNK)).arrayBuffer()); }
const YT = /^[A-Za-z0-9_-]{11}$/;

/** The app's own store functions (browser only). */
export async function defaultLiveDeps() {
    const lib = await import('./libraryStore.js');
    const setlistStore = await import('./setlistStore.js');
    const files = await import('./fileStore.js');
    const audio = await import('./audioSync/audioFileStore.js');
    const libAudio = await import('./audioSync/libraryAudio.js');
    const keys = await import('./songKey.js');
    const sf = await import('./soundFontStore.js');
    const ct = await import('./classtab/backup.js');
    const { collectAllSettings } = await import('./backupRestore.js');
    const { buildMpak } = await import('./mpak.js');
    const { listHistory } = await import('./audioSync/videoHistory.js');
    const syncStore = await import('./audioSync/syncStore.js');
    const enc = encodeURIComponent;
    const primaryFile = async (song) => {
        const tabs = song.tabOptions || [];
        for (const tab of [...tabs.filter((t) => t.id === song.defaultTabId), ...tabs.filter((t) => t.id !== song.defaultTabId)]) {
            if (!tab.fileStoreId) continue;
            const stored = await files.getStoredFile(tab.fileStoreId);
            if (!stored?.file) continue;
            stored.file.librarySongId = song.id;
            stored.file.tabId = tab.id;
            return stored.file;
        }
        return null;
    };
    return {
        getAllSongs: lib.getAllSongs,
        getRecents: () => lib.getRecents(500, { purge: false }),
        getAllSetlists: setlistStore.getAllSetlists,
        settings: () => collectAllSettings(),
        listSoundFonts: sf.listSoundFonts,
        getSoundFontData: sf.getSoundFontData,
        listClasstab: ct.listClasstab,
        getClasstabData: ct.getClasstabData,
        storedFileBytes: async (id) => { const s = await files.getStoredFile(id); return s?.file ? new Uint8Array(await s.file.arrayBuffer()) : null; },
        listAudio: audio.listAudioFiles,
        audioBytes: async (id) => toBytes((await audio.getAudioFile(id))?.data),
        // every key the song's data can be filed under: its own key, the plain "Artist - Title" key (a song that was given an own key keeps older data under the plain one),
        // the keys it remembers, and the names of its tab files (an import files audio under them too)
        songKeys: (song) => [...new Set([keys.songKeyFor(song), keys.baseSongKey(song), ...libAudio.songAudioKeys(song),
            ...(song.tabOptions || []).map((t) => String(t?.name || '').replace(/\.[A-Za-z0-9]{1,8}$/, '').trim())].filter(Boolean))],
        /** The two keys the reader's own data (slots, mappings, videos) can be under, most specific first. */
        mainKeys: (song) => [...new Set([keys.songKeyFor(song), keys.baseSongKey(song)].filter(Boolean))],
        keyHasData: (k) => {
            try { if (syncStore.listOwnRecords(k).length) return true; } catch { /* none */ }
            try { for (const slot of SLOTS) if (localStorage.getItem(`audio_file_${enc(k)}_${slot}`) || localStorage.getItem(`yt_track_${enc(k)}_${slot}`)) return true; } catch { /* none */ }
            return false;
        },
        attachedAudio: (song) => libAudio.readLibraryAudio(song.id).map((e) => e.audioId),
        videos: (songKey) => {
            const out = [];
            for (const slot of SLOTS) {
                let v = null; try { v = localStorage.getItem(`yt_track_${enc(songKey)}_${slot}`); } catch { v = null; }
                if (v && YT.test(v)) out.push({ videoId: v, slot });
                for (const h of listHistory(songKey, slot)) out.push({ videoId: h.videoId, slot });
            }
            return out;
        },
        describeSong: async (song, { forceAudioIds, excludeAudioIds, createdAt, songKey }) => {
            const file = await primaryFile(song);
            if (!file) return null;
            return buildMpak(file, { song, songKey: songKey || keys.songKeyFor(song), readOnly: true, describe: true, forceAudioIds, excludeAudioIds, createdAt });
        },
    };
}

const PACK_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The ids a song's pack can be filed under in the old cloud layout, as the backup looks them up (mtbackup.js packFromSyncStore): its own id, then its pack id. */
const cloudPackIds = (s) => [...new Set([s?.id, s?.packId].filter((x) => typeof x === 'string' && PACK_ID.test(x)))];
/** A song whose tabs have no file on this device: its files are in the cloud only (or nowhere). */
export const isCloudOnlySong = (s) => asArray(s?.tabOptions).length > 0 && !asArray(s.tabOptions).some((t) => t?.fileStoreId);

async function pool(items, limit, fn) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { for (;;) { const i = next++; if (i >= items.length) return; await fn(items[i], i); } }));
}

/**
 * The old cloud layout's pack of each cloud-only song: Map songId -> { packId, manifest, syncText }. Reads the manifests and the mapping files they name (small JSON), never audio.
 * A song whose pack is not there is left out. Reads several at a time, since each read is a round trip.
 */
async function readCloudPacks(remote, songs, onProgress) {
    const out = new Map();
    let n = 0;
    await pool(songs, 6, async (s) => {
        for (const pid of cloudPackIds(s)) {
            let manifest = null;
            try { manifest = JSON.parse(new TextDecoder().decode(await remote.read(`packs/${pid}/manifest.json`))); } catch (err) {
                if (err?.name === 'NotFoundError') continue;
                throw new Error(`The pack of ${s.title || pid} could not be read from your cloud (${err?.message || err}).`);
            }
            const syncText = {};
            for (const r of asArray(manifest.recordings)) for (const sp of Object.values(r?.sync && typeof r.sync === 'object' ? r.sync : {})) {
                if (typeof sp !== 'string' || sp in syncText) continue;
                try { syncText[sp] = new TextDecoder().decode(await remote.read(`packs/${pid}/${sp}`)); } catch { /* the planner lists it as unreadable */ }
            }
            out.set(s.id, { packId: pid, manifest, syncText });
            break;
        }
        onProgress({ phase: 'cloud', current: ++n, total: songs.length, name: s.title });
    });
    return out;
}

/**
 * Reads the live library. `exportedAt` is the record time of the files it plans (a resume must pass the same one, so the second run plans the same files).
 * @param deps   see defaultLiveDeps
 */
export async function openLiveLibrary(deps, { exportedAt = new Date().toISOString(), onProgress = () => {}, cloud = null } = {}) {
    const songs = (await deps.getAllSongs()).map((s) => JSON.parse(JSON.stringify(s)));
    const recents = await deps.getRecents();
    const setlists = await deps.getAllSetlists();
    const settings = deps.settings();
    const audioMetas = await deps.listAudio();
    const createdAt = exportedAt;

    // every stored tab gets the hash of its file, as stored: the planner matches tabs to scores by it
    let n = 0;
    for (const s of songs) {
        onProgress({ phase: 'reading', current: ++n, total: songs.length, name: s.title });
        for (const t of asArray(s.tabOptions)) {
            if (!t.fileStoreId || t.sha256) continue;
            const b = await deps.storedFileBytes(t.fileStoreId);
            if (b) t.sha256 = await sha256(b);
        }
    }

    // songs kept in the cloud only: their packs as the old cloud layout holds them (read only)
    const inCloudOnly = songs.filter(isCloudOnlySong);
    const cloudPacks = cloud?.remote && inCloudOnly.length ? await readCloudPacks(cloud.remote, inCloudOnly, onProgress) : new Map();
    const cloudSongs = { ids: new Set(), unreachable: cloud?.remote ? 0 : inCloudOnly.length, notFound: cloud?.remote ? inCloudOnly.filter((s) => !cloudPacks.has(s.id)).length : 0 };

    // audio to songs, by the keys each file records and the song's own keys and attachments
    const byKey = new Map();
    for (const m of audioMetas) for (const k of asArray(m.songKeys)) { const kk = lower(k); if (!byKey.has(kk)) byKey.set(kk, []); byKey.get(kk).push(m); }
    const metaById = new Map(audioMetas.map((m) => [m.id, m]));
    const ownAudio = new Map();
    const claimed = new Map();
    for (const s of songs) {
        const ids = new Set();
        for (const k of deps.songKeys(s)) for (const m of byKey.get(lower(k)) || []) ids.add(m.id);
        for (const id of deps.attachedAudio(s)) if (metaById.has(id)) ids.add(id);
        ownAudio.set(s.id, [...ids]);
        for (const id of ids) { if (!claimed.has(id)) claimed.set(id, []); claimed.get(id).push(s); }
    }
    // a file that more than one song claims (a tab name two songs share, a key two songs remember) goes to each of them, and the dry run lists it with the songs it matched
    const clashIds = new Set([...claimed].filter(([, list]) => list.length > 1).map(([id]) => id));
    const clashes = [...clashIds].map((id) => ({ id, name: metaById.get(id)?.name || id, size: metaById.get(id)?.size || 0, songs: claimed.get(id).map((x) => [x.artist, x.title].filter(Boolean).join(' - ') || x.id) }));

    /**
     * The recordings of a song from this device's own stores: each audio file the song claims (`own`) and each video it remembers. `skip`: audio ids and video ids to leave out
     * (already in the song's cloud pack). Every file it takes is placed. Resolves { files: Map path -> { audioId, length }, recs }.
     */
    async function localRecordings(s, own, { skipAudio = new Set(), skipVideos = new Set() } = {}) {
        const files = new Map(), recs = [];
        let i = 0;
        const used = new Set();
        for (const id of own) {
            if (skipAudio.has(id)) continue;
            const m = metaById.get(id);
            const b = await deps.audioBytes(id);
            if (!b) continue;
            let name = String(m?.name || `audio-${i + 1}`).replace(/[\\/]/g, '_');
            while (used.has(name.toLowerCase())) name = `${id.slice(0, 6)}-${name}`;
            used.add(name.toLowerCase());
            const path = `audio/${name}`;
            files.set(path, { audioId: id, length: b.length });
            recs.push({ id: `audio-${++i}`, role: i === 1 ? 'original' : 'alternate', label: String(m?.name || '').replace(/\.[^.]+$/, '') || `Audio ${i}`, sources: [{ type: 'file', path, mime: m?.type || 'audio/mpeg', sha256: await sha256(b), size: b.length }] });
            placed.add(id);
        }
        const seenV = new Set(skipVideos);
        let videos = 0;
        for (const key of deps.songKeys(s)) for (const v of deps.videos(key)) {
            if (seenV.has(v.videoId)) continue;
            seenV.add(v.videoId);
            videos++;
            recs.push({ id: `video-${videos}`, role: v.slot === 'backing' || v.slot === 'solo' ? v.slot : (videos === 1 && !recs.length ? 'original' : 'alternate'), sources: [{ type: 'youtube', videoId: v.videoId }] });
        }
        return { files, recs };
    }

    const packs = [], packScores = new Map(), extraRecordings = new Map(), refs = new Map(), placed = new Set();
    n = 0;
    for (const s of songs) {
        onProgress({ phase: 'songs', current: ++n, total: songs.length, name: s.title });
        const own = ownAudio.get(s.id);
        // the key the song's slots, mappings and videos are under: its own key, else the plain one when only that holds data (a song given an own key later)
        const mains = deps.mainKeys ? deps.mainKeys(s) : [];
        const dataKey = mains.find((k) => (byKey.get(lower(k)) || []).length || deps.keyHasData?.(k)) || mains[0];
        const desc = asArray(s.tabOptions).some((t) => t.fileStoreId) ? await deps.describeSong(s, { forceAudioIds: own, createdAt, songKey: dataKey }) : null;
        const archive = `live:${s.id}`;
        const inCloud = !desc ? cloudPacks.get(s.id) : null;
        if (inCloud) {
            // kept in the cloud only: a virtual pack over the old cloud layout, stored as loose files (planConversion forces it), recordings copied in the cloud
            const { packId, manifest, syncText } = inCloud;
            const carchive = `cloud:${packId}`;
            const scores = asArray(manifest.scores).map((sc) => ({ id: sc.id, path: sc.path, format: sc.format, size: sc.size ?? 0, sha256: sc.sha256 ? String(sc.sha256).toLowerCase() : null }));
            const recs = asArray(manifest.recordings);
            const info = { id: manifest.id ?? packId, hashes: new Set(scores.map((x) => x.sha256).filter(Boolean)), scores, manifestRecordings: JSON.parse(JSON.stringify(recs)), syncText,
                recordings: { count: recs.length, files: 0, fileBytes: 0, sync: recs.reduce((m, r) => m + Object.keys(r?.sync && typeof r.sync === 'object' ? r.sync : {}).length, 0) } };
            // the planner matches tabs to scores by hash: a tab with no hash here takes the score of the same file name, or the only score
            for (const t of asArray(s.tabOptions)) {
                if (t.sha256) continue;
                const named = scores.find((x) => x.sha256 && String(x.path).split('/').pop() === t.name) || (scores.length === 1 && s.tabOptions.length === 1 ? scores[0] : null);
                if (named?.sha256) t.sha256 = named.sha256;
            }
            cloudSongs.ids.add(s.id);
            const extra = [];
            if (scores.length) {
                packs.push({ packId, songId: s.id, path: carchive, size: 0, estimate: scores.reduce((m, x) => m + (x.size || 0), 0), cloud: true });
                packScores.set(packId, info);
            } else if (recs.length) extra.push({ archive: carchive, info });
            // this device's own audio and videos of the song: a file the pack already holds (same size and sha256) goes with the cloud copy; anything else is carried from here
            const inPack = recs.flatMap((r) => [...asArray(r?.sources), ...asArray(r?.stems).flatMap((x) => asArray(x?.sources))]);
            const skipAudio = new Set(), skipVideos = new Set(inPack.filter((x) => x?.type === 'youtube' && x.videoId).map((x) => x.videoId));
            for (const id of own) {
                const size = metaById.get(id)?.size;
                const same = inPack.filter((x) => x?.type === 'file' && x.sha256 && Number(x.size) === size);
                if (!same.length) continue;
                const b = await deps.audioBytes(id);
                const h = b ? await sha256(b) : null;
                if (h && same.some((x) => String(x.sha256).toLowerCase() === h)) { skipAudio.add(id); placed.add(id); }
            }
            const mine = await localRecordings(s, own, { skipAudio, skipVideos });
            if (mine.recs.length) {
                refs.set(archive, { manifest: null, files: mine.files });
                extra.push({ archive, info: { scores: [], hashes: new Set(), manifestRecordings: mine.recs, syncText: {}, recordings: { count: mine.recs.length } } });
            }
            if (extra.length) extraRecordings.set(s.id, extra.length === 1 ? extra[0] : extra);
            continue;
        }
        if (desc) {
            const files = new Map();
            const shaToStored = new Map(asArray(s.tabOptions).filter((t) => t.fileStoreId && t.sha256).map((t) => [t.sha256, t.fileStoreId]));
            for (const [path, v] of desc.files) {
                if (v && v.audioId) { files.set(path, { audioId: v.audioId, length: v.length }); placed.add(v.audioId); continue; }
                if (v && v.blob) {
                    const sc = desc.manifest.scores.find((x) => x.path === path);
                    const stored = sc && shaToStored.get(sc.sha256);
                    files.set(path, stored ? { storedFileId: stored, length: v.length } : new Uint8Array(await v.blob.arrayBuffer()));
                    continue;
                }
                files.set(path, v);
            }
            // a forced file the pack left out because the same bytes are in it already is placed too (one copy of the same audio)
            const hashes = new Set(desc.manifest.recordings.flatMap((r) => [...asArray(r.sources), ...asArray(r.stems).flatMap((x) => asArray(x?.sources))]).map((x) => x?.sha256).filter(Boolean));
            for (const id of own) if (!placed.has(id)) { const b = await deps.audioBytes(id); if (b && hashes.has(await sha256(b))) placed.add(id); }
            refs.set(archive, { manifest: desc.manifest, files });
            const dec = new TextDecoder();
            const syncText = {};
            for (const r of desc.manifest.recordings) for (const sp of Object.values(r.sync || {})) { const b = files.get(sp); if (b instanceof Uint8Array) syncText[sp] = dec.decode(b); }
            const scores = desc.manifest.scores.map((sc) => ({ id: sc.id, path: sc.path, format: sc.format, size: sc.size ?? files.get(sc.path)?.length ?? 0, sha256: sc.sha256 ? String(sc.sha256).toLowerCase() : null }));
            const hashSet = new Set(scores.map((x) => x.sha256).filter(Boolean));
            const recCount = { count: desc.manifest.recordings.length, files: 0, fileBytes: 0, sync: 0 };
            let size = 0;
            for (const v of files.values()) size += v.length ?? 0;
            packs.push({ packId: desc.packId, songId: s.id, path: archive, size: 0, estimate: size });   // size 0: the pack is assembled when it is written, so its exact size is not known here (its entries are checked one by one)
            packScores.set(desc.packId, { id: desc.packId, hashes: hashSet, scores, recordings: recCount, manifestRecordings: JSON.parse(JSON.stringify(desc.manifest.recordings)), syncText });
        } else {
            // no tab file here: its audio files and videos still belong to it
            const { files, recs } = await localRecordings(s, own);
            if (recs.length) {
                refs.set(archive, { manifest: null, files });
                extraRecordings.set(s.id, { archive, info: { scores: [], hashes: new Set(), manifestRecordings: recs, syncText: {}, recordings: { count: recs.length } } });
            }
        }
    }

    const fonts = await deps.listSoundFonts();
    const soundFonts = fonts.map((f) => ({ id: f.id, name: f.name, path: `live-sf:${f.id}`, size: f.size ?? 0, addedAt: f.addedAt ?? null }));
    const classtab = (await deps.listClasstab()).map((c) => ({ id: c.id, name: c.name || 'classtab.zip', path: `live-ct:${c.id}`, size: c.size ?? 0 }));
    const library = { songs, recents, setlists };
    const now = Date.parse(exportedAt) || Date.now();
    const header = {
        app: 'MajesticTab', format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt, live: true,
        summary: { songs: songs.length, setlists: setlists.length, recents: recents.length, packs: packs.length, soundFonts: soundFonts.length, classtab: classtab.length, bytes: [...packs, ...soundFonts, ...classtab].reduce((a, e) => a + (e.size || e.estimate || 0), 0) },
        library: toLibraryDoc(library, { now }), profile: toProfileDoc({ settings, soundFonts: fonts }, { now }), packs, soundFonts, classtab,
    };
    const unplaced = audioMetas.filter((m) => !placed.has(m.id)).map((m) => ({ id: m.id, name: m.name, size: m.size, songKeys: m.songKeys }));
    const audit = { audioTotal: audioMetas.length, placed: placed.size, unplaced, clashes };

    /** Bytes of one entry of a virtual pack. */
    async function* entryChunks(archive, entry) {
        const ref = refs.get(archive);
        const v = ref?.files.get(entry);
        if (!v) throw new Error(`${entry} is not in ${archive}`);
        if (v instanceof Uint8Array) { yield* slices(v); return; }
        const b = v.audioId ? await deps.audioBytes(v.audioId) : await deps.storedFileBytes(v.storedFileId);
        if (!b) throw new Error(`${entry} could not be read from the library`);
        yield* slices(b);
    }
    /** A whole pack: the manifest and the files, zipped as buildMpak does; each audio file goes to a Blob one at a time, so the pack is never in memory whole. */
    async function* packChunks(archive) {
        const ref = refs.get(archive);
        if (!ref?.manifest) throw new Error(`${archive} has no pack`);
        const files = new Map();
        for (const [path, v] of ref.files) {
            if (v instanceof Uint8Array) { files.set(path, v); continue; }
            if (v.storedFileId) { files.set(path, await deps.storedFileBytes(v.storedFileId)); continue; }
            const b = await deps.audioBytes(v.audioId);
            const blob = new Blob([b]);
            files.set(path, { source: blobSource(blob), start: 0, end: blob.size });
        }
        const { parts } = await coreBuildMpak(ref.manifest, files);
        for (const part of parts) {
            if (part instanceof Uint8Array) yield part;
            else if (part.source.blob) yield* blobSlices(part.source.blob.slice(part.start, part.end));
            else for (let at = part.start; at < part.end; at += CHUNK) yield await part.source.read(at, Math.min(part.end, at + CHUNK));
        }
    }
    // A file of a cloud pack is copied inside the cloud to its new place (when the store can). A file this device keeps (the executor's `keepHere`: pinned songs,
    // pinned songs, or every file with online-only off) is also read from the cloud and written here; the rest stays in the cloud only, as a synced library would keep it
    const remote = cloud?.remote || null;
    const cloudPath = (f) => `packs/${String(f.archive).slice(6)}/${f.entry}`;
    const isCloudFile = (f) => String(f.archive || '').startsWith('cloud:') && Boolean(f.entry);
    const source = {
        has: () => true,
        inCloud: (f) => isCloudFile(f) && typeof remote?.copy === 'function',
        /** Copies one file inside the cloud to its new path. Resolves the executor's result plus { inCloud: true, cloud: { r, size } } for the baseline. */
        copyInCloud: async (f) => {
            const from = cloudPath(f);
            const there = await remote.stat(f.to);
            if (there) {
                // a resume: our own copy, by size (the service's hash is not the sha256 the pack records)
                if (!f.size || there.size === f.size) return { change: 'unchanged', size: there.size, sha256: f.sha256, inCloud: true, cloud: { r: there.version, size: there.size } };
                return { change: 'kept', size: there.size, reason: 'a different file is already at this place in your cloud, so it was not replaced' };
            }
            const out = await remote.copy(from, f.to, { ifVersion: null });
            const back = await remote.stat(f.to);
            const bad = !back ? 'the copy in your cloud is not there' : (f.size && back.size !== f.size) ? `the copy in your cloud is ${back.size} bytes, the pack says ${f.size}`
                : (out?.contentHash && out?.sourceHash && out.contentHash !== out.sourceHash) ? 'the copy in your cloud has another content hash' : null;
            if (bad) { if (back) await remote.delete(f.to, { ifVersion: back.version }).catch(() => {}); return { change: 'failed', size: back?.size || 0, reason: `${bad}; it was removed` }; }
            return { change: 'added', size: back.size, sha256: f.sha256, inCloud: true, cloud: { r: back.version || out?.version, size: back.size } };
        },
        chunks: (f) => {
            const a = String(f.archive || '');
            if (a.startsWith('cloud:')) {
                if (!f.entry) return (async function* () { throw new Error('a pack kept in the cloud is stored as loose files, not copied whole'); })();
                if (!remote) return (async function* () { throw new Error('your cloud could not be reached'); })();
                return (async function* () { yield* slices(await remote.read(cloudPath(f))); })();
            }
            if (a.startsWith('live-sf:')) return (async function* () { const d = await deps.getSoundFontData(a.slice(8)); if (!d) throw new Error('the SoundFont could not be read'); yield* slices(toBytes(d)); })();
            if (a.startsWith('live-ct:')) return (async function* () { const d = await deps.getClasstabData(a.slice(8)); if (!d) throw new Error('the Classical tab archive could not be read'); yield* slices(toBytes(d)); })();
            return f.entry ? entryChunks(a, f.entry) : packChunks(a);
        },
    };
    return { live: true, header, packs, packScores, extraRecordings, source, audit, cloudSongs, cloud: cloud?.remote ? { location: cloud.location || '' } : null, has: () => true };
}
