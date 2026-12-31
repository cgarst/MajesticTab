// folderLibraryWrite.js
// The writes a song opened by path makes, onto the folder library's own store (never a per-key
// record), under the folder rules of the plan ("a folder per score"):
//   * a mapping of a score that lives in its own tab folder goes to `<Tab>/sync/<recording id>.json`;
//   * a mapping of a loose score, or of a recording a pack holds, goes to the song-level `sync/` and is named in song.json `sync`;
//   * a mapping file records its score as `scoreSha256`; the pack is never written, the folder and its score are never moved;
//   * song.json changes go through updateSongJson (ifVersion, a three-way merge on a conflict); a mapping file is written with ifVersion
//     and a conflict with another writer's different content is reported, never overwritten.
// A mapping the person clears is written with no points (nothing is deleted). Pure over a store, so the tests use memoryStore.
import { ConflictError, readText, writeText } from './storage/contract.js';
import { updateSongJson, stableStringify } from './storage/songJson.js';
import { cleanLayoutName, uniqueName, foldName } from './storage/layoutNames.js';
import { sha256 } from './mpak/core/index.js';
import { saveStemsJson, newStemsJson } from './storage/stemsJson.js';
import { isTextTabId } from './storage/songView.js';
import { libraryRule } from './storage/libraryRules.js';
import { cleanProvenance } from './provenance.js';

const dec = (b) => new TextDecoder().decode(b);

function targetFor(view, score, rec, scoreSha) {
    const hit = rec?.syncs.find((s) => s.score === scoreSha)?.origins.find((o) => (o.kind === 'tab-folder' || o.kind === 'song.json') && o.file);
    if (hit) return { rel: hit.file, named: hit.kind === 'song.json', inTab: hit.kind === 'tab-folder' };
    const tab = score.sources.find((s) => s.kind === 'tab-folder');
    if (tab) return { rel: null, named: false, inTab: true, tabDir: tab.dir };
    return { rel: null, named: false };
}

/**
 * Writes the mapping of one recording for one score.
 * @param view  the merged view of the song (before the edit)
 * @param req   { scoreSha, recordingId, anchorType, points (Music Pack points), autoMapVersion?: number|null, newRecording?: song.json recording entry to add }
 * @param versions  Map path -> version last seen by this session (updated here), for ifVersion
 * @param base  { opened, songBaseline }: `opened` says `versions` holds what the song's files were when it opened (a file not in it did not exist then); `songBaseline` is { get(), set(v) } for song.json as it was then ({ doc, version } | null)
 * @returns { ok: true, path } | { ok: false, reason: 'unknown-score' | 'alternate-mapping' | 'unknown-recording' | 'conflict' }
 */
export async function writeMappingFile(store, view, { scoreSha, recordingId, anchorType, points, newRecording = null, autoMapVersion = null }, versions = new Map(), { opened = false, songBaseline } = {}) {
    const score = (view.scores || []).find((s) => s.sha256 === scoreSha);
    if (!score) return { ok: false, reason: 'unknown-score' };
    const rec = view.recordings.find((r) => r.id === recordingId) || null;
    if (rec?.alternateSyncOf) return { ok: false, reason: 'alternate-mapping' };
    if (!rec && !newRecording) return { ok: false, reason: 'unknown-recording' };
    let t = targetFor(view, score, rec, scoreSha);
    if (t.tabDir) t = { ...t, rel: `${t.tabDir}/sync/${recordingId}.json` };
    else if (!t.rel) {
        const used = new Set([...view.recordings.flatMap((r) => r.syncs.flatMap((s) => s.origins.map((o) => o.file))), ...(view.unnamedSync || [])]);
        // a second mapping of the recording takes a suffix: the score's sha256 start, or for a text tab its name as a file-safe word
        const suffix = isTextTabId(scoreSha) ? scoreSha.slice(5).replace(/\.txt$/i, '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 24) || 'text' : scoreSha.slice(0, 8);
        t = { rel: used.has(`sync/${recordingId}.json`) ? `sync/${recordingId}-${suffix}.json` : `sync/${recordingId}.json`, named: false, inTab: false };
    }
    const path = `${view.path}/${t.rel}`;

    const entry = await store.stat(path);
    let prev = null;
    if (entry) { try { prev = JSON.parse(await readText(store, path)); } catch { prev = null; } }
    const base = { ...(prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}) };
    // a text tab's id is its name (`file:<name>`, edited in place): recorded as `score`, never as a sha256
    if (isTextTabId(scoreSha)) delete base.scoreSha256;
    if (Number.isInteger(autoMapVersion) && autoMapVersion >= 1) base.autoMapVersion = autoMapVersion;
    else if (!points.some((p) => p?.source === 'auto')) delete base.autoMapVersion;
    const data = { ...base, version: 1, recording: recordingId, anchorType, ...(isTextTabId(scoreSha) ? { score: scoreSha } : { scoreSha256: scoreSha }), points };
    const text = JSON.stringify(data, null, 2) + '\n';
    const ifVersion = versions.has(path) ? versions.get(path) : (opened ? null : (entry ? entry.version : null));   // opened: the version seen when the song opened, not at this write
    try {
        const { version } = await writeText(store, path, text, { ifVersion });
        versions.set(path, version);
    } catch (err) {
        if (!(err instanceof ConflictError)) throw err;
        const now = await store.stat(path);
        let stored = null;
        if (now) { try { stored = JSON.parse(await readText(store, path)); } catch { stored = null; } }
        if (!stored || stableStringify({ a: stored.anchorType, p: stored.points }) !== stableStringify({ a: anchorType, p: points })) return { ok: false, reason: 'conflict' };
        versions.set(path, now.version);   // the other writer wrote the same mapping: nothing to do
    }

    if ((!t.inTab && !t.named) || newRecording) {   // a song-level mapping is named in song.json; a tab folder's is found by its place
        const saved = await updateSongJson(store, view.path, (doc) => {
            if (newRecording && !doc.recordings.some((r) => r?.id === newRecording.id)) doc.recordings.push(newRecording);
            unhide(doc, newRecording);
            if (!t.inTab && !doc.sync.some((e) => e?.file === t.rel)) doc.sync.push({ recording: recordingId, score: scoreSha, file: t.rel });
        }, songBaseline ? { baseline: songBaseline.get() } : {});
        songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    }
    return { ok: true, path };
}

/**
 * Pins or unpins a path song: `pinned: true` in its song.json (the key is removed when unpinned; absent = not pinned), through updateSongJson (ifVersion, merged on a conflict).
 * A book folder has no song.json and is refused. Resolves { ok: true, pinned } or { ok: false, reason: 'not-a-song' }.
 */
export async function writePinned(store, view, pinned, { songBaseline } = {}) {
    if (!view || view.kind === 'book') return { ok: false, reason: 'not-a-song' };
    const saved = await updateSongJson(store, view.path, (doc) => { if (pinned) doc.pinned = true; else delete doc.pinned; }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    return { ok: true, pinned: saved.doc?.pinned === true };
}

/** Makes one of a path song's scores its default tab (`defaultTab` in its song.json, by the score's sha256), through updateSongJson (ifVersion, merged on a conflict). */
export async function writeDefaultTab(store, view, sha256, { songBaseline } = {}) {
    if (!view || view.kind === 'book') return { ok: false, reason: 'not-a-song' };
    if (!(view.scores || []).some((s) => s.sha256 === sha256)) return { ok: false, reason: 'unknown-tab' };
    const saved = await updateSongJson(store, view.path, (doc) => { doc.defaultTab = sha256; }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    return { ok: true, defaultTab: saved.doc?.defaultTab ?? null };
}

/**
 * Sets the track number, the year and the disc number of a path song in `song` of its song.json (the same override object as title, artist and album), through updateSongJson (ifVersion, merged on
 * a conflict). A value of null removes it; `song` is removed when it ends up empty. Undefined leaves a field alone. A value that is not a whole number (track 1 to 999, year 1000 to 2999, disc 1 to 99)
 * is refused with { ok: false, reason: 'bad-value' } and nothing is written. A book folder has no song.json: { ok: false, reason: 'not-a-song' }.
 */
export async function writeSongFacts(store, view, { trackNumber, year, disc, names }, { songBaseline } = {}) {
    if (!view || view.kind === 'book') return { ok: false, reason: 'not-a-song' };
    const okTrack = (v) => v === undefined || v === null || (Number.isInteger(v) && v >= 1 && v <= 999);
    const okYear = (v) => v === undefined || v === null || (Number.isInteger(v) && v >= 1000 && v <= 2999);
    const okDisc = (v) => v === undefined || v === null || (Number.isInteger(v) && v >= 1 && v <= 99);
    if (!okTrack(trackNumber) || !okYear(year) || !okDisc(disc)) return { ok: false, reason: 'bad-value' };
    const saved = await updateSongJson(store, view.path, (doc) => {
        const song = doc.song && typeof doc.song === 'object' ? doc.song : {};
        // a chosen disc 1 is written too: MusicBrainz fills only a blank, so it will not move the song back to another disc
        for (const [k, v] of [['trackNumber', trackNumber], ['year', year], ['disc', disc]]) {
            if (v === undefined) continue;
            if (v === null) delete song[k]; else song[k] = v;
        }
        // `names` ({ title, artist, album }): a name that song.json already carries follows a rename, so the folder and the facts agree (song.json wins over the folder name
        // in the view). A name the folder cannot hold as typed ("?", ":", a trailing ".") is added, or the list would show the folder's version of it
        for (const k of ['title', 'artist', 'album']) {
            const name = names?.[k];
            if (typeof name !== 'string' || !name) continue;
            if ((typeof song[k] === 'string' && song[k].trim()) || cleanLayoutName(name) !== name.normalize('NFC')) song[k] = name;
        }
        if (Object.keys(song).length) doc.song = song; else delete doc.song;
    }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    return { ok: true, trackNumber: saved.doc?.song?.trackNumber ?? null, year: saved.doc?.song?.year ?? null };
}

/**
 * What MusicBrainz found for a path song, written to its song.json `song`: the year and `ids.musicbrainz` (recording, artist, releaseGroup). FILLS ONLY: a year or an id
 * the person (or a pack) already put there is never replaced, and other `ids` entries are kept. Nothing is written when nothing is blank. Same ifVersion rules as every
 * song.json write. The cover is not stored: it is derived from the release group id and kept in the device-local art cache.
 * `replace: true` is the album page's Update metadata, which the person pressed: a value MusicBrainz gives replaces the one there (a value it does not give is still kept).
 * @returns { ok: true, wrote: { year, ids: [keys] } } | { ok: false, reason: 'not-a-song' | 'bad-value' }
 */
export async function writeSongMusicBrainz(store, view, { year, ids, trackNumber = null, length = null, disc = null, replace = false } = {}, { songBaseline } = {}) {
    if (!view || view.kind === 'book') return { ok: false, reason: 'not-a-song' };
    const okYear = year == null || (Number.isInteger(year) && year >= 1000 && year <= 2999);
    const mb = ids && typeof ids === 'object' ? ids : {};
    const clean = {};
    for (const k of ['recording', 'artist', 'releaseGroup', 'release']) if (mb[k] != null && mb[k] !== '') clean[k] = String(mb[k]);
    if (!okYear || Object.values(clean).some((v) => !/^[0-9a-f-]{36}$/i.test(v))) return { ok: false, reason: 'bad-value' };
    const wrote = { year: false, ids: [], trackNumber: false, length: false, disc: false };
    const posInt = (v, max) => Number.isInteger(v) && v > 0 && v <= max;
    const saved = await updateSongJson(store, view.path, (doc) => {
        Object.assign(wrote, { year: false, ids: [], trackNumber: false, length: false, disc: false });
        const song = doc.song && typeof doc.song === 'object' ? doc.song : {};
        const takes = (k, v) => (replace ? song[k] !== v : song[k] == null);
        if (year != null && takes('year', year)) { song.year = year; wrote.year = true; }
        // the track number, length (seconds) and disc are filled the same way: only where song.json has none
        if (posInt(trackNumber, 999) && takes('trackNumber', trackNumber)) { song.trackNumber = trackNumber; wrote.trackNumber = true; }
        if (posInt(length, 86400) && takes('length', length)) { song.length = length; wrote.length = true; }
        if (posInt(disc, 99) && disc > 1 && takes('disc', disc)) { song.disc = disc; wrote.disc = true; }
        if (replace && disc === 1 && song.disc != null) { delete song.disc; wrote.disc = true; }
        const sids = song.ids && typeof song.ids === 'object' && !Array.isArray(song.ids) ? song.ids : {};
        const have = sids.musicbrainz && typeof sids.musicbrainz === 'object' && !Array.isArray(sids.musicbrainz) ? sids.musicbrainz : {};
        const next = { ...have };
        for (const [k, v] of Object.entries(clean)) if (replace ? next[k] !== v : next[k] == null || next[k] === '') { next[k] = v; wrote.ids.push(k); }
        if (wrote.ids.length) { sids.musicbrainz = next; song.ids = sids; }
        if (wrote.year || wrote.ids.length || wrote.trackNumber || wrote.length || wrote.disc) doc.song = song;
    }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    return { ok: true, wrote: { ...wrote, ids: [...wrote.ids] } };
}

/**
 * Sets the tuning the player gave a PDF or text tab (`tabs.<id>.tuning`, with its string count when the tuning says it). No tuning ("Not set") is kept as an
 * empty string, so a value from the file or an older entry does not come back.
 */
export async function writeTabTuning(store, view, { tabId, tuning, stringCount = null }, { songBaseline } = {}) {
    if (!view || view.kind === 'book') return { ok: false, reason: 'not-a-song' };
    const score = (view.scores || []).find((s) => s.sha256 === tabId);
    if (!score) return { ok: false, reason: 'unknown-tab' };
    const value = typeof tuning === 'string' ? tuning.trim() : '';
    const saved = await updateSongJson(store, view.path, (doc) => {
        const entry = { ...(doc.tabs[tabId] ?? score.meta ?? {}), tuning: value };
        if (Number.isInteger(stringCount) && stringCount > 0) entry.stringCount = stringCount;
        doc.tabs[tabId] = entry;
    }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    return { ok: true };
}

/** Fills the details a tab entry lacks (`tuning`, `stringCount`, `hasEmbeddedAudio`) into `entry`; a detail already there, even an empty tuning ("Not set"), is kept. */
export function fillTabDetails(entry, details = {}) {
    if (typeof details.tuning === 'string' && details.tuning && entry.tuning == null) entry.tuning = details.tuning;
    if (Number.isInteger(details.stringCount) && details.stringCount > 0 && !(Number.isInteger(entry.stringCount) && entry.stringCount > 0)) entry.stringCount = details.stringCount;
    if (details.hasEmbeddedAudio === true) entry.hasEmbeddedAudio = true;
    return entry;
}

/**
 * Fills details of a tab that song.json does not have yet (`tuning`, `stringCount`, `hasEmbeddedAudio`) from reading the score. A detail already there, even an empty
 * tuning ("Not set"), is kept: this only fills.
 */
export async function writeTabDetails(store, view, { tabId, details = {} }, { songBaseline } = {}) {
    if (!view || view.kind === 'book') return { ok: false, reason: 'not-a-song' };
    const score = (view.scores || []).find((s) => s.sha256 === tabId);
    if (!score) return { ok: false, reason: 'unknown-tab' };
    const saved = await updateSongJson(store, view.path, (doc) => {
        const entry = { ...(doc.tabs[tabId] ?? score.meta ?? {}) };
        doc.tabs[tabId] = fillTabDetails(entry, details);
    }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    return { ok: true };
}

/**
 * Links a MIDI file to a song's text or PDF tab: the file goes into the song folder and song.json `synthMidi` names it; the one it replaces is deleted.
 * `midi` null removes the linked file. A MIDI inside a .mpak is not touched (the pack is never written).
 * @returns { ok: true, file: name | null } | { ok: false, reason }
 */
export async function writeSynthMidi(store, view, midi, { songBaseline } = {}) {
    if (!view || view.kind === 'book') return { ok: false, reason: 'not-a-song' };
    const prefix = `${view.path}/`;
    const previous = view.synthMidi || null;
    let file = null;
    if (midi) {
        const bytes = midi.data instanceof Uint8Array ? midi.data : new Uint8Array(midi.data);
        if (!bytes.byteLength) return { ok: false, reason: 'empty-file' };
        const top = (await store.list(prefix)).filter((e) => !e.path.slice(prefix.length).includes('/'));
        const taken = new Set(top.map((e) => foldName(e.path.slice(prefix.length))));
        let name = cleanLayoutName(midi.name, { kind: 'file', fallback: 'score.mid' });
        if (!/\.midi?$/i.test(name)) name = `${name}.mid`;
        const hash = await sha256(bytes);
        for (const e of top) {
            if (!/\.midi?$/i.test(e.path) || (e.size != null && e.size !== bytes.byteLength)) continue;
            if (await sha256(await store.read(e.path)) === hash) { file = e.path.slice(prefix.length); break; }
        }
        if (!file) {
            file = uniqueName(name, taken, { kind: 'file' });
            try { await store.write(`${prefix}${file}`, bytes, { ifVersion: null }); } catch (err) { if (err instanceof ConflictError) return { ok: false, reason: 'conflict' }; throw err; }
        }
    }
    const saved = await updateSongJson(store, view.path, (doc) => { if (file) doc.synthMidi = file; else delete doc.synthMidi; }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    if (previous && previous !== file) {
        const entry = await store.stat(`${prefix}${previous}`);
        if (entry) await store.delete(`${prefix}${previous}`, { ifVersion: entry.version });
    }
    return { ok: true, file };
}

/** A video added again after its Remove hid a pack's copy (song.json `removed`) shows again. */
function unhide(doc, newRecording) {
    const keys = (newRecording?.sources || []).filter((s) => s.type === 'youtube').map((s) => `yt:${s.videoId}`);
    if (keys.length && Array.isArray(doc.removed)) doc.removed = doc.removed.filter((k) => !keys.includes(k));
}

/** Chooses (or clears, with `recordingId: null`) the recording for a role in song.json `selected`, adding `newRecording` when it is not in the song yet. */
export async function writeSelected(store, view, { role, recordingId, newRecording = null }, { songBaseline } = {}) {
    if (!['original', 'backing', 'solo'].includes(role)) return { ok: false, reason: 'unknown-role' };
    const saved = await updateSongJson(store, view.path, (doc) => {
        if (newRecording && !doc.recordings.some((r) => r?.id === newRecording.id)) doc.recordings.push(newRecording);
        unhide(doc, newRecording);
        const sel = doc.selected && typeof doc.selected === 'object' ? doc.selected : {};
        if (recordingId == null) delete sel[role]; else sel[role] = recordingId;
        if (Object.keys(sel).length) doc.selected = sel; else delete doc.selected;
    }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    return { ok: true };
}

/**
 * Adds an audio file to a path song: the file goes into the song folder (a name that is not taken, never over another file) and song.json gets a
 * `recordings` entry for it with its sha256 and size. A file already in the song (same sha256 and size) is reused, nothing is written. The new
 * recording is not chosen for any role: that is the person's explicit pick. Writes only to `store` (the flag-gated library store).
 * @param req  { name, data (ArrayBuffer | Uint8Array), role?: 'original' | 'backing' | 'solo' | 'alternate' (default 'original'; the player's add flow always passes the person's choice) }
 * @returns { ok: true, recordingId, path, sha256, size, added } | { ok: false, reason }
 */
export async function writeAudio(store, view, { name, data, role = 'original', provenance = null }, { songBaseline } = {}) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!bytes.byteLength) return { ok: false, reason: 'empty-file' };
    const hash = await sha256(bytes);
    const known = view.recordings.find((r) => !r.stems && r.sources.some((s) => s.type === 'file' && s.sha256 === hash && (s.size == null || s.size === bytes.byteLength)));
    if (known) {
        const src = known.sources.find((s) => s.type === 'file' && s.sha256 === hash);
        return { ok: true, recordingId: known.id, path: `${view.path}/${src.path}`, sha256: hash, size: bytes.byteLength, added: false };
    }
    const taken = new Set((await store.list(`${view.path}/`)).filter((e) => !e.path.slice(view.path.length + 1).includes('/')).map((e) => foldName(e.path.slice(view.path.length + 1))));
    const file = uniqueName(cleanLayoutName(name, { kind: 'file', fallback: 'Audio' }), taken, { kind: 'file' });
    const path = `${view.path}/${file}`;
    try { await store.write(path, bytes, { ifVersion: null }); } catch (err) { if (err instanceof ConflictError) return { ok: false, reason: 'conflict' }; throw err; }
    const ids = new Set(view.recordings.map((r) => r.id));
    let recordingId = `a-${hash.slice(0, 8)}`;
    for (let i = 2; ids.has(recordingId); i++) recordingId = `a-${hash.slice(0, 8)}-${i}`;
    const saved = await updateSongJson(store, view.path, (doc) => {
        if (!doc.recordings.some((r) => r?.id === recordingId)) doc.recordings.push({ id: recordingId, role: ['backing', 'solo', 'alternate'].includes(role) ? role : 'original', sources: [{ type: 'file', path: file, size: bytes.byteLength, sha256: hash }], ...(cleanProvenance(provenance) ? { provenance: cleanProvenance(provenance) } : {}) });
    }, songBaseline ? { baseline: songBaseline.get() } : {});
    songBaseline?.set(saved.doc ? { doc: saved.doc, version: saved.version } : null);
    return { ok: true, recordingId, path, sha256: hash, size: bytes.byteLength, added: true };
}

/**
 * Adds a set of stems to a path song as a stem group: a folder `<Song>/<Group name>/` with the audio files and a `stems.json` (stemsJson.js) listing each file's
 * name, instrument, sha256 and size. Writes only to `store`; nothing is written into song.json (the pick is the person's, through writeSelected) or a pack.
 * Order: stems.json first (the intended files with their hashes), then each file, each verified by reading it back (size and sha256). A failure stops the add and
 * deletes nothing: what was written stays, and the result says what is there and what is not, so the half-made group shows as a stem recording with missing files
 * (view.missing) and the person decides. A set whose sha256 values equal those of a stem group the song already has is not added again.
 * @param req  { groupName?: string (default 'Stems'), mix?: recording id, stems: [{ name (file name), label?, instrument?, data }] }
 * @returns { ok: true, added, recordingId, dir, leadFile, files }
 *        | { ok: false, reason, dir?, stemsJson: boolean, written: [file], notWritten: [file], partial: boolean }
 */
export async function writeStemGroup(store, view, { groupName = 'Stems', mix = null, stems }) {
    if (!Array.isArray(stems) || !stems.length) return { ok: false, reason: 'no-files', stemsJson: false, written: [], notWritten: [], partial: false };
    const items = [];
    for (const s of stems) {
        const bytes = s.data instanceof Uint8Array ? s.data : new Uint8Array(s.data);
        if (!bytes.byteLength) return { ok: false, reason: 'empty-file', stemsJson: false, written: [], notWritten: [], partial: false };
        items.push({ s, bytes, hash: await sha256(bytes) });
    }
    const wanted = items.map((i) => i.hash).sort().join(',');
    const same = view.recordings.find((r) => r.stemGroup && r.sources.map((x) => x.sha256 || '').sort().join(',') === wanted);
    if (same) return { ok: true, added: false, recordingId: same.id, dir: same.stemGroup.dir, leadFile: same.stemGroup.stems[0]?.file ?? null, files: same.stemGroup.stems.map((x) => x.file) };

    const prefix = `${view.path}/`;
    const top = new Set((await store.list(prefix)).map((e) => foldName(e.path.slice(prefix.length).split('/')[0])));
    top.add('sync');
    const dir = uniqueName(cleanLayoutName(groupName, { kind: 'folder', fallback: 'Stems' }), top, { kind: 'folder' });
    const folder = `${view.path}/${dir}`;
    const taken = new Set(['stems.json']);
    for (const i of items) { i.file = uniqueName(cleanLayoutName(i.s.name, { kind: 'file', fallback: 'Stem' }), taken, { kind: 'file' }); taken.add(foldName(i.file)); }
    const fail = (reason, written, stemsJson) => ({
        ok: false, reason, dir, stemsJson, written, notWritten: items.map((i) => i.file).filter((f) => !written.includes(f)), partial: stemsJson || written.length > 0,
    });
    const written = [];
    try {
        const doc = { ...newStemsJson(), ...(mix ? { mix } : {}), stems: items.map((i) => ({ file: i.file, name: i.s.label || i.file.replace(/\.[^.]+$/, ''), instrument: i.s.instrument || 'other', sha256: i.hash, size: i.bytes.byteLength, ...(cleanProvenance(i.s.provenance) ? { provenance: cleanProvenance(i.s.provenance) } : {}) })) };
        await saveStemsJson(store, folder, { base: null, baseVersion: null, next: doc });
    } catch (err) { return fail(err instanceof ConflictError ? 'conflict' : (err?.message || 'error'), written, false); }
    for (const i of items) {
        const path = `${folder}/${i.file}`;
        try {
            await store.write(path, i.bytes, { ifVersion: null });
            const back = await store.stat(path);
            if (!back || back.size !== i.bytes.byteLength || (await sha256(await store.read(path))) !== i.hash) return fail('verify-failed', written, true);
            written.push(i.file);
        } catch (err) { return fail(err instanceof ConflictError ? 'conflict' : (err?.message || 'error'), written, true); }
    }
    return { ok: true, added: true, recordingId: await libraryRule('stemGroupId', { dir }), dir, leadFile: items[0].file, files: items.map((i) => i.file) };
}
