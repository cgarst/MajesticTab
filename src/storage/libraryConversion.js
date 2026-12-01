// storage/libraryConversion.js
// The in-app conversion of the old library into the folder library (plan stage 6), as plain functions on injected parts so they run in node: a store that follows
// contract.js (the library's own IndexedDB store in the app), a small key-value table for the manifest (the device-local cache database), and an opened snapshot
// (openBackup's result). Nothing here knows the flag, the DOM or the old stores; nothing here touches the old library. The one cloud write is the live source's: the
// recordings of songs kept in the cloud only are copied inside the cloud to their new folders (decided 2026-11-29), and runConversion marks them cloud-only in the
// baseline of that location, so the first sync takes them as there and unchanged. The old cloud layout is only read.
//
// The app converts from the LIVE stores (conversionLiveSource.js, read only: `opened.live`, with its own `source`). A snapshot of the old library (.mtbackup version 3) is
// required first as the safety copy and is checked (verifyBackupArchive), but it is not what is converted. A backup opened with openBackup can still be the source (tests,
// tools): then a resume needs the same file. A live resume reads the stores again with the record time kept in the manifest, so the same data gives the same files.
//
//   snapshotKey(header)                      a short name of one snapshot (its time and counts), kept in the manifest so a resume can tell it is the same file
//   planConversion(opened, { deviceId })     reads each pack's manifest and plans the files (planPackBackupConversion); pure otherwise
//   describeConversion(plan, { existing })   the dry run in plain sentences: { counts, summary, parked, notices, blockers }
//   runConversion({ store, kv, opened, plan, ... })   writes the tree; manifest first; stops at the first failure; cancel; resumable; seals the versions at the end
//   undoPlan / undoConversion({ store, kv })  removes only what the conversion created (planned paths that were not in the store before), nothing else
//   conversionStatus(kv)                     the manifest, or null
//
// The manifest (kv key `conversion:manifest`, on this device only, in no backup and no sync):
//   { version, id, state: 'running' | 'stopped' | 'failed' | 'done' | 'undoing', startedAt, finishedAt, snapshot: { key, name, size, saved: 'file' | 'download' | 'none' },
//     deviceId, preexisting: [path], planned: [path], sealed: { path: version } | null, counts, stopped, summary }
// `planned` is every path the plan writes; `preexisting` is what the store held before the first write (a fresh run starts only on an empty store, so it is empty then).
// What the conversion created is planned minus preexisting, whatever state it stopped in, so an interrupted or crashed run can be undone without a record of each write.
// `sealed` is the version of every created file once the run ended: a file whose version differs at undo time was changed since and is kept unless the caller says otherwise.
import { checkBackupHeader } from './mtbackup.js';
import { planPackBackupConversion, readPackScores, backupSource, runPackBackupConversion, describePackConversion } from './packBackupConversion.js';
import { recordPath } from './libraryRecords.js';
import { emptyBaseline, treeBaselineKey, isCloudOnlyVersion, CLOUD_ONLY, TREE_CURRENT_KEY } from './treeSync.js';
import { isHashedPath } from './onlineOnly.js';

export const MANIFEST_KEY = 'conversion:manifest';
const MANIFEST_VERSION = 1;
const asArray = (v) => (Array.isArray(v) ? v : []);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const gb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/** A short name of one snapshot: its time and counts. The same file always has the same key; a backup made again later does not. */
export const snapshotKey = (header) => `${header?.exportedAt || ''}|${header?.summary?.songs ?? ''}|${header?.summary?.packs ?? ''}|${header?.summary?.bytes ?? ''}`;

/** Every path the plan writes (song and book files, song.json, profile.json, sync files, and the `_library/` records). */
export function plannedPaths(plan) {
    const out = new Set();
    for (const f of asArray(plan.files)) out.add(f.to);
    for (const j of [...asArray(plan.bookJson), ...asArray(plan.textFiles), ...asArray(plan.songJson)]) out.add(j.path);
    if (plan.profile) out.add(plan.profile.path);
    const r = plan.records || {};
    for (const [kind, items] of [['setlist', r.setlists], ['pin', r.pins], ['tombstone', r.tombstones]]) for (const { stem } of asArray(items)) out.add(recordPath(kind, stem));
    if (r.recents) out.add(recordPath('recents', r.recents.stem));
    return [...out].sort();
}

/**
 * Plans the conversion of an opened snapshot: reads each pack's manifest (never audio), then plans the files. Deterministic for one snapshot and device
 * (record times come from the snapshot's own time), which is what lets a second run find the first run's files equal.
 * `packRule` and `ambiguous` are the planner's (see planPackBackupConversion): how a song that has a pack is stored. No rule is built into the run; the caller chooses and a resume must pass the same one.
 * Resolves { plan, scores } where `scores` has the packs that did not open (listed by describeConversion).
 */
export async function planConversion(opened, { deviceId = null, onProgress = () => {}, packRule = 'pack', ambiguous = 'pack', scores: known = null } = {}) {
    checkBackupHeader(opened.header);
    const scores = known || (opened.live ? opened.packScores : await readPackScores(opened, { onProgress }));
    // a song kept in the cloud only is always stored as loose files: its recordings can then be copied inside the cloud, where a pack would have to be built here
    const inCloud = opened.cloudSongs?.ids || new Set();
    const rule = !inCloud.size ? packRule : (song, sig) => (inCloud.has(song.id) ? 'loose'
        : typeof packRule === 'function' ? packRule(song, sig) : packRule === 'signals' ? ((sig.kind === 'ambiguous' ? ambiguous : sig.kind) === 'loose' ? 'loose' : 'pack') : packRule);
    const plan = planPackBackupConversion(opened.header, { deviceId, has: opened.has, packScores: scores, onProgress, packRule: rule, ambiguous, extraRecordings: opened.extraRecordings || null });
    if (typeof rule === 'function' && plan.rule) plan.rule.mode = packRule;   // the person's choice, for the dry run and Save list
    // what the dry run says about the cloud: songs carried from it, their files copied there (recordings counted apart), and songs it could not give
    const copied = asArray(plan.files).filter((f) => String(f.archive || '').startsWith('cloud:'));
    const recordings = copied.filter((f) => f.kind === 'recording-audio');
    plan.cloud = { songs: inCloud.size, files: copied.length, recordings: recordings.length, bytes: copied.reduce((n, f) => n + (f.size || 0), 0),
        unreachable: opened.cloudSongs?.unreachable || 0, notFound: opened.cloudSongs?.notFound || 0, canCopy: Boolean(opened.source?.inCloud) };
    return { plan, scores };
}

/**
 * The dry run in plain words. `existing` is how many files the library store holds now. Pure.
 * Returns { counts, summary: [string] (what will be made), parked: [string] (what is not carried, and why), notices: [string] (what stays as it is), blockers: [string] (why it cannot start) }.
 */
const FIELD = { length: 'length', mediumNumber: 'disc number', coverUrl: 'cover link' };
export function describeConversion(plan, { existing = 0, unreadablePacks = [], resuming = false, audit = null } = {}) {
    const c = plan.counts;
    const total = c.songs + c.slices;                       // every song folder, slices of books included
    const noFile = Math.max(0, total - c.packFiles - c.looseSongs - c.slices);
    const summary = [
        `${plural(total, 'song')} will get a folder: ${c.packFiles} with their pack${c.looseSongs ? `, ${c.looseSongs} as loose files` : ''}, ${plural(c.slices, 'slice')} of a book and ${noFile} with only a description.`,
        `${plural(c.books, 'book')}${c.bookFiles ? `, with ${plural(c.bookFiles, 'PDF')} taken out of ${plural(c.containers, 'album container')}` : ''}.`,
        `${plural(c.packFiles, 'pack')}, ${plural(c.soundfonts, 'SoundFont')} and ${plural(c.classtab, 'Classical tab archive')} will be copied exactly as they are, ${gb(c.bytes)} in all.`,
        `${plural(c.setlists, 'setlist')} with ${plural(c.setlistEntries, 'entry', 'entries')}, ${plural(c.recents, 'recent open')}, ${plural(c.pins, 'pin')} and ${plural(c.songPins, 'pinned song')}.`,
    ];
    const parked = [];
    const rule = plan.rule || { counts: { pack: 0, loose: 0, ambiguous: 0 }, songs: [], mode: 'pack' };
    const ambiguousList = rule.songs.filter((x) => x.signal === 'ambiguous').map((x) => ({ songId: x.songId, title: x.title, artist: x.artist, decision: x.decision, why: x.why }));
    if (c.looseFiles) summary.push(`${plural(c.looseSongs, 'song')} stored as loose files: ${plural(c.looseFiles, 'score file')} taken out of their packs, with their audio, mappings and recordings.`);
    for (const k of asArray(plan.conflicts)) parked.push(k.kind === 'same-folder' ? `Two songs share the folder name ${k.path.replace(/ \(\d+\)$/, '')}: the later one will be named ${k.path}. Nothing is merged.` : `Two folder names differ only in case (${k.used} and ${k.other}); both use ${k.used}.`);
    for (const u of asArray(plan.unmapped)) parked.push(`Not carried: ${u.title || u.path || u.packId || u.kind || 'an item'}${u.reason ? ` (${u.reason})` : u.kind ? ` (${u.kind})` : ''}.`);
    // recordings of an album container whose album has no song of that title: not carried, each file named with its size
    for (const k of asArray(plan.parked)) {
        for (const it of asArray(k.items)) {
            const what = it.files.length ? it.files.map((f) => `${f.name} · ${gb(f.size)}`).join(', ') : `${plural(it.videos, 'video')}`;
            parked.push(`Not carried: ${it.label || it.id} from the album container ${k.title} (${what}). The album has no song of that title to take it.`);
        }
        if (!asArray(k.items).length) parked.push(`${plural(k.recordings, 'recording')} of the album container ${k.title} have no song to go to and are not carried.`);
    }
    if (asArray(plan.alreadyThere).length) parked.push(`${plural(plan.alreadyThere.length, 'recording')} of album containers are not copied again, because the song's own pack already holds the same audio.`);
    const ru = plan.records?.unmapped || [];
    const KIND = {
        'recent-unknown-song': (n) => `${plural(n, 'recent open')} cannot point at a song folder (a whole book opened as a PDF) and ${n === 1 ? 'is' : 'are'} not carried.`,
        'setlist-entry-unknown-song': (n) => `${plural(n, 'setlist entry', 'setlist entries')} name a song the library no longer has and ${n === 1 ? 'is' : 'are'} not carried.`,
        'pinned-container': (n) => `${plural(n, 'pinned album container')} ${n === 1 ? 'is' : 'are'} not carried (a book has no pin).`,
    };
    const counted = {};
    for (const x of ru) counted[x.kind] = (counted[x.kind] || 0) + 1;
    for (const [kind, n] of Object.entries(counted)) parked.push(KIND[kind] ? KIND[kind](n) : `${plural(n, 'record')} (${kind}) could not be carried.`);
    for (const n of asArray(plan.notes)) {
        if (/^\d+ album container|^\d+ song\(s\) whose tabs are page ranges|^\d+ recording\(s\) of container|^the pack of container /.test(n)) continue;   // said above in plain words
        const m = /^(\w+) is not carried for (\d+) song\(s\)/.exec(n);
        const t = /^(\d+) tab\(s\) were not written/.exec(n);
        parked.push(m ? (m[1] === 'coverUrl' ? `The cover picture of ${plural(Number(m[2]), 'song')} is not carried: it is not from the Cover Art Archive, which the new library shows covers from.` : `The ${FIELD[m[1]] || m[1]} of ${plural(Number(m[2]), 'song')} is not carried: the folder library has no place for it.`) : t ? `${plural(Number(t[1]), 'tab')} keep${t[1] === '1' ? 's' : ''} none of ${t[1] === '1' ? 'its' : 'their'} details (label, tuning), because the tab is not a score of the song's pack.` : /^collections are not carried/.test(n) ? 'Collections are not carried: the folder library has none.' : n);
    }
    if (audit?.unplaced?.length) parked.push(`${plural(audit.unplaced.length, 'audio file')} in your library belong${audit.unplaced.length === 1 ? 's' : ''} to no song and ${audit.unplaced.length === 1 ? 'is' : 'are'} not carried: ${audit.unplaced.slice(0, 5).map((u) => u.name).join(', ')}${audit.unplaced.length > 5 ? ', …' : ''}.`);
    for (const p of unreadablePacks) parked.push(`The pack for ${p.name} could not be read (${p.reason}); its song is converted without a score.`);
    const cl = plan.cloud || { songs: 0, recordings: 0, bytes: 0, unreachable: 0, notFound: 0 };
    if (cl.songs) summary.unshift(`${plural(cl.songs, 'song')} from your cloud: ${cl.files ? `${plural(cl.files, 'file')} (${gb(cl.bytes)}) are copied inside your cloud to the new layout. This device gets the ones it keeps, as it does after a sync; the rest stay in your cloud until they're opened.` : 'their details come to this device.'}`);
    if (cl.notFound) parked.push(`${plural(cl.notFound, 'song')} ${cl.notFound === 1 ? 'has' : 'have'} no file on this device or in your cloud and ${cl.notFound === 1 ? 'is' : 'are'} converted with ${cl.notFound === 1 ? 'its' : 'their'} details only.`);
    const notices = cl.songs ? [
        'Your old cloud library is not changed. You can remove it later in Settings to free the space.',
        'The library on this device is not changed or removed.',
    ] : [
        'The library on this device is not changed or removed.',
        'Nothing is read from the cloud or sent to it while the conversion runs. Your cloud copy of the library is not changed.',
    ];
    const blockers = [];
    // a song kept only in the cloud is never converted as an empty description: without the cloud the conversion waits
    if (cl.unreachable) blockers.push(`${plural(cl.unreachable, 'song')} ${cl.unreachable === 1 ? 'is' : 'are'} kept only in your cloud, and your cloud could not be reached. Connect to the internet and open this again.`);
    if (existing > 0 && !resuming) blockers.push(`The new library already holds ${plural(existing, 'file')}. The conversion starts only on an empty one, so it never mixes with files you made yourself. Delete the new library under Delete all data, then try again.`);
    if (audit) {
        // a file of an album container that is set aside does not reach a song, though the reader found it
        const setAside = asArray(plan.parked).reduce((n, k) => n + asArray(k.items).reduce((m, it) => m + it.files.length, 0), 0);
        const carried = Math.max(0, audit.placed - setAside);
        summary.push(`${plural(carried, 'audio file')} of ${audit.audioTotal} in your library go${carried === 1 ? 'es' : ''} to ${carried === 1 ? 'its song' : 'their songs'}.`);
        // a file more than one song matched goes to each: one line per set of songs
        const groups = new Map();
        for (const c of asArray(audit.clashes)) {
            const key = c.songs.join('\u0000');
            if (!groups.has(key)) groups.set(key, { songs: c.songs, files: [], size: 0 });
            const g = groups.get(key); g.files.push(c.name); g.size += c.size || 0;
        }
        for (const g of groups.values()) {
            const names = g.files.length > 5 ? `${g.files.slice(0, 5).join(', ')}, …` : g.files.join(', ');
            summary.push(`${plural(g.files.length, 'audio file')} (${names}; ${gb(g.size)}) match${g.files.length === 1 ? 'es' : ''} ${g.songs.length} songs (${g.songs.join(', ')}). Each of them gets a copy.`);
        }
    }
    return { counts: c, summary, parked, notices, blockers, audit, rule: { mode: rule.mode, ambiguous: rule.ambiguous, counts: rule.counts }, ambiguousList };
}

const RULE_NAME = { signals: 'By how each song was added', pack: 'Every song as a pack', loose: 'Every song as loose files' };
const SIGNAL_HEAD = { ambiguous: 'No record of how it was added', pack: 'Came from a pack', loose: 'Added as files' };

/**
 * The dry run as plain text, for "Save list": the summary, every song that has a pack with how it is stored and why, and everything not carried. Pure.
 * `d` is describeConversion's result for the same plan; `when` is the time printed at the top.
 */
export function conversionReportText(plan, d, { when = '', snapshot = '' } = {}) {
    const rule = plan.rule || { songs: [], mode: 'pack' };
    const lines = ['MajesticTab: dry run of Convert this library', ...(when ? [when] : []), ...(snapshot ? [`Snapshot: ${snapshot}`] : []), `How songs are stored: ${RULE_NAME[rule.mode] || rule.mode}`, '', 'Summary'];
    for (const s of d.summary) lines.push(`- ${s}`);
    const name = (x) => `${x.title || 'Untitled'}${x.artist ? ` · ${x.artist}` : ''}`;
    const songs = asArray(rule.songs).slice().sort((a, b) => name(a).localeCompare(name(b)));
    for (const kind of ['ambiguous', 'pack', 'loose']) {
        const group = songs.filter((x) => x.signal === kind);
        if (!group.length) continue;
        lines.push('', `${SIGNAL_HEAD[kind]} (${group.length})`);
        for (const x of group) lines.push(`- ${name(x)}\t${x.decision === 'loose' ? 'Loose files' : 'Pack'}\t${x.why || ''}`);
    }
    if (d.parked.length) { lines.push('', 'Not carried, or named differently'); for (const p of d.parked) lines.push(`- ${p}`); }
    if (d.blockers.length) { lines.push('', 'Cannot start'); for (const b of d.blockers) lines.push(`- ${b}`); }
    return `${lines.join('\n')}\n`;
}

// ---- the manifest ----

export const conversionStatus = async (kv) => (await kv.get(MANIFEST_KEY)) || null;

/** True while a manifest says the conversion is not finished and not removed: 'running' (interrupted if no run is live), 'stopped', 'failed' or 'undoing'. */
export const isUnfinished = (m) => Boolean(m) && ['running', 'stopped', 'failed', 'undoing'].includes(m.state);

const newId = () => `c-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const idle = async (store) => (await store.list('')).map((e) => ({ path: e.path, version: e.version }));
/** Files the app writes on its own when the flag is first on (the one-time copy of the old Classical pins, `_library/pins/`): they do not make the store "not empty", and undo keeps them. */
export const isAutoFile = (path) => /^_library\/pins\/[^/]+\.json$/.test(path);
/** How many files in the store count against "the conversion starts only on an empty one". */
export const userFileCount = (entries) => entries.filter((e) => !isAutoFile(e.path)).length;

/**
 * Writes the tree. Resolves { ok, state, reason?, run?, manifest }:
 *   refused (nothing written, no manifest changed): reason 'sync-running', 'already-converted', 'undo-unfinished', 'unfinished' (a run is waiting: pass resume), 'other-snapshot', 'not-empty'
 *   otherwise the manifest is saved first, the files are written create-only and verified, and the state ends as 'done', 'stopped' (cancelled) or 'failed' (the file that failed is removed again; the earlier files stay so a resume continues).
 * @param o.snapshot  { name, size, saved } what to remember about the snapshot file
 * @param o.rule      { packRule, ambiguous } as used to plan; kept in the manifest, and a resume with another rule is refused ('other-rule') because it would plan other files
 * @param o.resume    continue an unfinished run (the same snapshot is required)
 * @param o.isSyncRunning  () => boolean; a running sync refuses the conversion
 */
export async function runConversion({ store, kv, opened, plan, deviceId = null, snapshot = null, rule = null, resume = false, shouldStop = () => false, onProgress = () => {}, isSyncRunning = () => false, verifyHashMax = Infinity, now = Date.now, keepHere = () => false }) {
    if (isSyncRunning()) return { ok: false, reason: 'sync-running' };
    // A backup file of the old library is offered, not required (decided 2026-11-28: the old library stays untouched until the person removes it, so it
    // is the fallback). One that was made must have passed its check.
    if (snapshot && snapshot.verified !== true) return { ok: false, reason: 'no-snapshot' };
    const key = opened.live ? 'live' : snapshotKey(opened.header);
    let manifest = await conversionStatus(kv);
    if (manifest?.state === 'done') return { ok: false, reason: 'already-converted', manifest };
    if (manifest?.state === 'undoing') return { ok: false, reason: 'undo-unfinished', manifest };
    if (manifest) {
        if (resume && manifest.rule && rule && (manifest.rule.packRule !== rule.packRule || manifest.rule.ambiguous !== rule.ambiguous)) return { ok: false, reason: 'other-rule', manifest };
        if (!resume) return { ok: false, reason: 'unfinished', manifest };
        if ((manifest.source || manifest.snapshot?.key) !== key) return { ok: false, reason: 'other-snapshot', manifest };
        manifest = { ...manifest, state: 'running', stopped: null, sealed: null };
    } else {
        const have = await idle(store);
        if (userFileCount(have)) return { ok: false, reason: 'not-empty', existing: userFileCount(have) };
        manifest = { version: MANIFEST_VERSION, id: newId(), state: 'running', startedAt: now(), finishedAt: null, source: key, recordTime: opened.header.exportedAt, snapshot: snapshot ? { key: snapshot.key || null, name: snapshot.name || '', size: snapshot.size ?? null, saved: snapshot.saved || 'file', verifiedAt: snapshot.verifiedAt || null } : { key: null, name: '', size: null, saved: 'none', verifiedAt: null }, deviceId, rule, preexisting: have.map((e) => e.path), planned: plannedPaths(plan), sealed: null, counts: null, stopped: null, summary: null };
    }
    await kv.put(MANIFEST_KEY, manifest);

    let run;
    try {
        run = await runPackBackupConversion(store, plan, opened.source || backupSource(opened), { onProgress, shouldStop, verifyHashMax, keepHere });
    } catch (err) {
        run = { ok: false, stopped: { path: '', reason: err.message }, files: [], counts: { added: 0, unchanged: 0, kept: 0, failed: 1 }, records: null, bytesWritten: 0 };
    }
    // files copied inside the cloud go in that location's baseline (and that location is made the library's current one), so the first sync takes them as there and
    // unchanged: one also written here as synced, any other as cloud-only, with a score's hash cached from the pack (folderLibrary.js scoreHasher) so the list
    // keeps its tab without reading it. Also after a stop or failure: what was copied is marked, and a resume finds it there.
    const inCloud = asArray(run.files).filter((f) => f.inCloud && f.cloud);
    if (inCloud.length && opened.cloud?.location) {
        const key = treeBaselineKey(opened.cloud.location);
        const base = (await kv.get(key)) || emptyBaseline();
        const files = { ...(base.files || {}) };
        for (const f of inCloud) {
            const here = f.here ? await store.stat(f.path).catch(() => null) : null;
            files[f.path] = here ? { l: here.version, r: f.cloud.r, size: f.cloud.size } : { l: CLOUD_ONLY, r: f.cloud.r, size: f.cloud.size };
            if (!here && f.sha256 && isHashedPath(f.path)) await kv.put(`scoreHash:${f.path}`, { l: null, r: f.cloud.r, sha256: f.sha256 });
        }
        await kv.put(key, { ...base, files });
        await kv.put(TREE_CURRENT_KEY, opened.cloud.location);
    }
    onProgress({ phase: 'sealing', current: 0, total: 0, name: '' });
    const created = new Set(manifest.planned);
    for (const p of manifest.preexisting) created.delete(p);
    const sealed = {};
    for (const e of await store.list('')) if (created.has(e.path)) sealed[e.path] = e.version;
    const cancelled = run.stopped?.reason === 'stopped';
    manifest = {
        ...manifest, state: run.ok ? 'done' : cancelled ? 'stopped' : 'failed', finishedAt: now(), sealed,
        counts: { ...run.counts, records: run.records ? { written: run.records.written.length, existing: run.records.existing.length } : null, files: Object.keys(sealed).length, bytesWritten: run.bytesWritten, inCloud: inCloud.length, bytesInCloud: run.bytesInCloud || 0 },
        stopped: run.stopped || null,
        // what a done screen can say after a reload, when the plan is gone: the counts and the parked lines of the dry run
        summary: { planned: manifest.planned.length, created: Object.keys(sealed).length, songs: plan.counts.songs + plan.counts.slices, books: plan.counts.books, bytes: plan.counts.bytes, parked: describeConversion(plan).parked,
            kept: run.files.filter((f) => f.change === 'kept').map((f) => ({ path: f.path, reason: f.reason })) },
    };
    await kv.put(MANIFEST_KEY, manifest);
    return { ok: run.ok, state: manifest.state, run, manifest };
}

/** Records in the manifest how the conversion's last step, sending the library to the sync location, went: { state: 'sent' | 'partly' | 'not-sent' | 'no-location', ... }. */
export async function noteCloudSync(kv, info) {
    const m = await conversionStatus(kv);
    if (m) await kv.put(MANIFEST_KEY, { ...m, cloudSync: info });
}

// ---- undo ----

/**
 * What an undo would do, without changing anything: { manifest, remove: [path], changed: [path] (kept unless removeChanged), missing: n, addedSince: [path] (files that are not the
 * conversion's: never touched) }. Null when there is no manifest.
 */
export async function undoPlan({ store, kv }) {
    const manifest = await conversionStatus(kv);
    if (!manifest) return null;
    const pre = new Set(manifest.preexisting);
    const mine = new Set(manifest.planned.filter((p) => !pre.has(p)));
    const have = new Map((await store.list('')).map((e) => [e.path, e.version]));
    const remove = [], changed = [], addedSince = [];
    let missing = 0;
    // A download (online-only): a file that was in the cloud only and has been opened since came down as it is in the cloud; the sync record
    // shows that (its device version is the one fetched), so it is the download's, not a change the person made
    const base = manifest.source === 'download' && manifest.location ? (await kv.get(treeBaselineKey(manifest.location)))?.files || {} : {};
    const fetchedAsIs = (p) => isCloudOnlyVersion(manifest.sealed?.[p]) && base[p]?.l === have.get(p);
    for (const p of mine) {
        if (!have.has(p)) { missing++; continue; }
        if (manifest.sealed && manifest.sealed[p] !== undefined && manifest.sealed[p] !== have.get(p) && !fetchedAsIs(p)) changed.push(p); else remove.push(p);
    }
    for (const p of have.keys()) if (!mine.has(p) && !pre.has(p)) addedSince.push(p);
    return { manifest, remove: remove.sort(), changed: changed.sort(), missing, addedSince: addedSince.sort() };
}

/**
 * Removes what the conversion created: every planned path that was not in the store before, one file at a time with the version it has now (a file changed meanwhile is a
 * conflict and is kept). Files changed since the run ended are kept unless `removeChanged`. The manifest is marked 'undoing' first, so an interrupted undo is finished by running it again,
 * and removed at the end when nothing of the conversion is left. The old library is never read or written. Resolves { ok, removed, kept: [{ path, reason }], missing, addedSince, left }.
 */
export async function undoConversion({ store, kv, removeChanged = false, shouldStop = () => false, onProgress = () => {}, isSyncRunning = () => false }) {
    if (isSyncRunning()) return { ok: false, reason: 'sync-running' };
    const plan = await undoPlan({ store, kv });
    if (!plan) return { ok: false, reason: 'nothing-to-undo' };
    // The old library was removed (oldLibraryRemoval.js): the converted library is the only copy, so it is never undone
    if (plan.manifest.oldRemovedAt) return { ok: false, reason: 'old-removed' };
    // A downloaded library (runDownload) is undone on this device only. Its files are also the cloud library, so the baseline of that sync location is
    // forgotten first, in this same step and before any file is removed: the next sync then sees the cloud files as new and downloads them, and never
    // takes the removals here as deletions to send.
    if (plan.manifest.source === 'download') {
        if (!plan.manifest.location) return { ok: false, reason: 'no-location' };
        await kv.put(treeBaselineKey(plan.manifest.location), emptyBaseline());
    }
    const manifest = { ...plan.manifest, state: 'undoing' };
    await kv.put(MANIFEST_KEY, manifest);
    const have = new Map((await store.list('')).map((e) => [e.path, e.version]));
    const todo = [...plan.remove, ...(removeChanged ? plan.changed : [])];
    const kept = removeChanged ? [] : plan.changed.map((path) => ({ path, reason: 'changed since the conversion' }));
    let removed = 0, n = 0;
    for (const path of todo) {
        if (shouldStop()) { kept.push({ path, reason: 'stopped' }); break; }
        onProgress({ phase: 'undo', current: ++n, total: todo.length, name: path });
        try { if (await store.delete(path, { ifVersion: have.get(path) })) removed++; } catch (err) { kept.push({ path, reason: err.message }); }
    }
    const after = await undoPlan({ store, kv });
    const left = after.remove.length + (removeChanged ? after.changed.length : 0);
    // Only files the person changed are left: they are theirs now and the conversion is over; anything else left (stopped, a failed delete) keeps the manifest so undo can run again
    if (left === 0) await kv.delete(MANIFEST_KEY); else await kv.put(MANIFEST_KEY, { ...manifest, state: 'undoing' });
    const ok = left === 0;
    return { ok, removed, kept, missing: plan.missing, addedSince: plan.addedSince, left };
}

export { describePackConversion };

/** Notes in the manifest that the old library was removed after a finished conversion: from then on undo is refused. */
export async function markOldLibraryRemoved(kv, now = Date.now()) {
    const m = await conversionStatus(kv);
    if (!m || m.state !== 'done') return false;
    await kv.put(MANIFEST_KEY, { ...m, oldRemovedAt: now });
    return true;
}

/**
 * The cloud hand-over, step 1 (conversionMarker.js): this device downloads a library another device converted, in place of converting its own.
 * `syncTree({ shouldStop, onProgress })` runs one confirmed tree sync with the sync location into this device's new library (folderLibrary.syncTree).
 * The manifest says source 'download', so the prompt does not come back and the old library can be removed later; the old library is not touched.
 * A stopped or partly failed download stays 'stopped' and the next run continues it (tree sync plans again what is missing).
 * `carry()` (step 2, lateEdits.js) runs once after a complete download and carries over what changed here after the conversion; its report is kept in
 * the manifest (`carried`) for the download screen.
 * The files it brought are remembered (`planned`, and `sealed` once complete), so undoConversion can remove them from this device only, by the same rules
 * as a conversion's undo; that undo first forgets the location's sync baseline so nothing reaches the cloud.
 * @returns { ok, state, counts } | { ok: false, reason: 'converted-here' | 'sync-running' | 'not-synced', manifest? }
 */
export async function runDownload({ kv, store, syncTree, carry = null, marker = null, location = '', shouldStop = () => false, onProgress = () => {}, isSyncRunning = () => false, now = Date.now }) {
    if (isSyncRunning()) return { ok: false, reason: 'sync-running' };
    let manifest = await conversionStatus(kv);
    if (manifest && manifest.source !== 'download') return { ok: false, reason: 'converted-here', manifest };
    if (manifest?.state === 'done') return { ok: true, state: 'done', counts: manifest.counts, already: true };
    if (!manifest) {
        const have = await store.list('');
        manifest = { version: MANIFEST_VERSION, id: newId(), state: 'running', source: 'download', startedAt: now(), finishedAt: null, location, marker,
            snapshot: { key: null, name: '', size: null, saved: 'none', verifiedAt: null }, preexisting: have.map((e) => e.path), planned: [], sealed: null, counts: null, stopped: null, summary: null };
    } else manifest = { ...manifest, state: 'running', stopped: null, location: location || manifest.location, marker: marker || manifest.marker };
    await kv.put(MANIFEST_KEY, manifest);
    let out;
    try { out = await syncTree({ shouldStop, onProgress }); } catch (err) { out = { error: err?.message || String(err) }; }
    const counts = out?.report?.counts || null;
    const complete = out?.status === 'done' && !out.stopped && !counts?.failed;
    // Step 2: after a complete download, what changed on this device after the conversion is carried over (lateEdits.js), once. It is written
    // before the download's files are sealed, so undo treats the carried files and merges as part of the download.
    let carried = manifest.carried || null;
    if (complete && carry && !carried) {
        try { carried = await carry({ shouldStop, onProgress }); } catch (err) { carried = { error: err?.message || String(err) }; }
        manifest = { ...manifest, carried };
    }
    const listed = await store.list('');
    const files = listed.length;
    // what this download brought (for undo): every file that was not here before it started; sealed with its version once the download is complete
    const pre = new Set(manifest.preexisting);
    const brought = listed.filter((e) => !pre.has(e.path));
    const planned = [...new Set([...(manifest.planned || []), ...brought.map((e) => e.path)])].sort();
    // a continued download adds to what the stopped runs already brought down or kept in the cloud
    const tally = { files, received: (manifest.counts?.received ?? 0) + (counts?.received ?? 0), listed: (manifest.counts?.listed ?? 0) + (counts?.listed ?? 0) };
    const next = complete
        ? { ...manifest, planned, sealed: Object.fromEntries(brought.map((e) => [e.path, e.version])), state: 'done', finishedAt: now(), counts: tally, summary: { songs: marker?.songs ?? null, books: 0 } }
        : { ...manifest, planned, state: 'stopped', counts: tally,
            stopped: { reason: out?.error || (out?.stopped ? 'cancelled' : counts?.failed ? `${counts.failed} file${counts.failed === 1 ? '' : 's'} could not be downloaded` : (out?.status ? `the sync did not run (${out.status})` : 'the sync location could not be read')) } };
    await kv.put(MANIFEST_KEY, next);
    if (!out || out.error || !out.status) return { ok: false, reason: 'not-synced', manifest: next };
    return { ok: complete, state: next.state, counts: next.counts, stopped: Boolean(out.stopped) };
}
