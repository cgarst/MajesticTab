// storage/libraryRecordsMigration.js
// Stage 4b: moving the records of library.json to `_library/` per-record files and song.json pins. A PLANNER (pure), a DRY-RUN REPORT and an
// EXECUTOR that writes the new files to a given store only. Nothing calls it from the app; library.json is never removed or changed here
// (retiring it is stage 6's).
//
// Input of the planner (plain data):
//   library     the `library` object of a backup / library.json shape: { songs, recents, setlists } (a `collections` list is ignored, as decided)
//   migration   the output of planLibraryMigration (libraryMigrationPlan.js): `songs` and `references` give each song id its path
//   settings    optional, the backup's settings: `majestictab_pinned_artists` (list of names) and `majestictab_classtab_pins` ({ composers, pieces })
//   tombstones  optional, today's tombstones.json: { version, items: { 'p:<pack id>': { at } } }
//   deviceId    the device the recents belong to (they go to recents/<device>.json); without it recents are reported and not planned
//   now         time used for pins (the old pins carry none) and as the record time of new files
//
// Choices where the plan leaves one (the option that changes less behaviour):
//   - a setlist entry is { id, path, sha256 }: the path of its song and the sha256 of the score of the tab it named (its default tab when it
//     named none, else the first). A score with no known hash gets sha256 null and is counted in `warnings` (reconcile can fill it in later).
//   - a recent is the song's path, that score hash and openedAt; recents of the old library all go to the one device file being migrated,
//     newest first, capped at the same 15 as today.
//   - a pinned piece has `composer` beside `name` (its title), since the plan's { kind, name, pinnedAt } cannot name a piece alone.
//   - a song's pin is `pinned: true` in its song.json (the library record holds a boolean). An album container is not a song folder, so its pin is reported, not written.
//   - old tombstones are keyed `p:<pack id>`; a key that is not the pack id of a song in the library cannot be given a path and is reported.
//     Soundfont and Classical-file tombstones (`s:`, `c:`) are not library records and stay with their own sync.
//   - the executor only CREATES: a file that exists already is left alone (and counted), an unreadable one is reported and never replaced.
import { checkStorePath, ConflictError } from './contract.js';
import {
    KINDS, RECENTS_LIMIT, recordPath, setlistFileStem, deviceFileStem, pinFileStem, tombstoneFileStem,
    newSetlist, newRecents, newPin, newTombstone, readRecord, listRecords,
} from './libraryRecords.js';
import { readSongJson, updateSongJson, same, JsonDocError } from './songJson.js';

const asArray = (v) => (Array.isArray(v) ? v : []);
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const text = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const HEX64 = /^[0-9a-f]{64}$/i;

function settingValue(settings, key) {
    const v = settings?.[key];
    if (typeof v !== 'string') return v ?? null;
    try { return JSON.parse(v); } catch { return null; }
}

/**
 * Plans the records. Returns:
 *   { setlists: [{ stem, doc }], recents: { stem, doc } | null, pins: [{ stem, doc }], tombstones: [{ stem, doc }], songPins: [{ songId, path }],
 *     unmapped: [{ kind, ... }], warnings: [{ kind, ... }], notes: [string] }
 * `unmapped` is what could not be carried (it stays in library.json, which is untouched); `warnings` is what was carried with a gap.
 */
export function planRecordsMigration({ library = {}, migration, settings = null, tombstones = null, deviceId = null, now = Date.now(), recentsLimit = RECENTS_LIMIT } = {}) {
    if (!isObj(migration) || !Array.isArray(migration.songs)) throw new TypeError('planRecordsMigration needs the output of planLibraryMigration as `migration`');
    const songsById = new Map(asArray(library.songs).filter((s) => isObj(s) && s.id != null).map((s) => [s.id, s]));
    const pathOf = new Map();
    for (const s of migration.songs) if (s?.songId != null && s.kind !== 'album-files' && !pathOf.has(s.songId) && s.kind !== 'book') pathOf.set(s.songId, s.path);
    for (const r of asArray(migration.references)) if (r?.from != null && r.to && !pathOf.has(r.from)) pathOf.set(r.from, r.to);

    const unmapped = [], warnings = [], notes = [];

    const scoreHash = (songId, tabId) => {
        const song = songsById.get(songId);
        const tabs = asArray(song?.tabOptions);
        const tab = (tabId != null && tabs.find((t) => t?.id === tabId)) || tabs.find((t) => t?.id === song?.defaultTabId) || tabs[0] || null;
        const h = tab && typeof tab.sha256 === 'string' && HEX64.test(tab.sha256) ? tab.sha256.toLowerCase() : null;
        return h;
    };

    // setlists
    const setlists = [], stems = new Map();
    for (const list of asArray(library.setlists)) {
        if (!isObj(list) || list.id == null || text(list.id) === '') { unmapped.push({ kind: 'setlist-without-id' }); continue; }
        const id = text(list.id);
        const stem = setlistFileStem(id);
        if (stems.has(stem)) { unmapped.push({ kind: 'setlist-file-name-clash', id, with: stems.get(stem) }); continue; }
        stems.set(stem, id);
        const doc = newSetlist(id, text(list.name), now);
        if (num(list.createdAt) !== null) doc.createdAt = list.createdAt;
        if (num(list.updatedAt) !== null) doc.updatedAt = list.updatedAt;
        const used = new Set();
        asArray(list.items).forEach((item, i) => {
            const songId = item?.songId;
            const path = pathOf.get(songId);
            if (!path) { unmapped.push({ kind: 'setlist-entry-unknown-song', setlistId: id, entryId: item?.id ?? null, songId: songId ?? null }); return; }
            let entryId = text(item.id) || `e${i + 1}`;
            while (used.has(entryId)) entryId += '_';
            used.add(entryId);
            const sha256 = scoreHash(songId, item.tabId ?? null);
            if (!sha256) warnings.push({ kind: 'score-hash-unknown', where: 'setlist', setlistId: id, entryId, path });
            doc.entries.push({ id: entryId, path, sha256 });
        });
        setlists.push({ stem, doc });
    }

    // recents
    let recents = null;
    const recentRows = asArray(library.recents).filter((r) => isObj(r) && r.librarySongId != null);
    if (recentRows.length) {
        if (!deviceId) unmapped.push({ kind: 'recents-without-device', count: recentRows.length });
        else {
            const byPath = new Map();
            for (const r of recentRows) {
                const path = pathOf.get(r.librarySongId);
                if (!path) { unmapped.push({ kind: 'recent-unknown-song', recordId: r.id ?? null, songId: r.librarySongId }); continue; }
                const openedAt = num(r.openedAt) ?? 0;
                const sha256 = scoreHash(r.librarySongId, r.tabId ?? null);
                if (!sha256) warnings.push({ kind: 'score-hash-unknown', where: 'recents', path });
                const cur = byPath.get(path);
                if (!cur || openedAt > cur.openedAt) byPath.set(path, { path, sha256, openedAt });
            }
            const entries = [...byPath.values()].sort((a, b) => b.openedAt - a.openedAt || (a.path < b.path ? -1 : 1));
            if (entries.length > recentsLimit) notes.push(`${entries.length - recentsLimit} older recent(s) are not carried (the list keeps the last ${recentsLimit})`);
            if (entries.length) {
                const doc = newRecents(deviceId, now);
                doc.entries = entries.slice(0, recentsLimit);
                recents = { stem: deviceFileStem(deviceId), doc };
            }
        }
    }

    // pins: artists, Classical composers and pieces from the settings
    const pins = [], pinStems = new Set();
    const addPin = (spec) => {
        const doc = newPin(spec, now);
        const stem = pinFileStem(doc);
        if (pinStems.has(stem)) return;       // the same name pinned twice (spellings that fold alike) is one pin
        pinStems.add(stem);
        pins.push({ stem, doc });
    };
    const artists = settingValue(settings, 'majestictab_pinned_artists');
    if (artists !== null && !Array.isArray(artists)) unmapped.push({ kind: 'pins-malformed', key: 'majestictab_pinned_artists' });
    for (const name of asArray(artists)) {
        if (typeof name === 'string' && name.trim()) addPin({ kind: 'artist', name });
        else unmapped.push({ kind: 'pin-malformed', pinKind: 'artist' });
    }
    const classtab = settingValue(settings, 'majestictab_classtab_pins');
    if (classtab !== null && !isObj(classtab)) unmapped.push({ kind: 'pins-malformed', key: 'majestictab_classtab_pins' });
    for (const name of asArray(classtab?.composers)) {
        if (typeof name === 'string' && name.trim()) addPin({ kind: 'composer', name });
        else unmapped.push({ kind: 'pin-malformed', pinKind: 'composer' });
    }
    for (const p of asArray(classtab?.pieces)) {
        if (isObj(p) && typeof p.composer === 'string' && p.composer.trim() && typeof p.title === 'string' && p.title.trim()) addPin({ kind: 'piece', name: p.title, composer: p.composer });
        else unmapped.push({ kind: 'pin-malformed', pinKind: 'piece' });
    }

    // song pins
    const songPins = [];
    for (const s of songsById.values()) {
        if (!s.pinned) continue;
        if (s.isAlbumTabContainer) { unmapped.push({ kind: 'pinned-container', songId: s.id }); continue; }
        const path = pathOf.get(s.id);
        if (!path) { unmapped.push({ kind: 'pinned-song-unknown-path', songId: s.id }); continue; }
        songPins.push({ songId: s.id, path });
    }

    // tombstones of today's tombstones.json
    const tomb = [], tombStems = new Set();
    const packKeyOf = new Map();
    for (const s of songsById.values()) { packKeyOf.set(`p:${s.id}`, s.id); if (s.packId != null) packKeyOf.set(`p:${s.packId}`, s.id); }
    for (const [key, v] of Object.entries(isObj(tombstones?.items) ? tombstones.items : {})) {
        if (!key.startsWith('p:')) { notes.push(`tombstone ${key} is not a song and stays with its own sync`); continue; }
        const at = num(v?.at);
        const songId = packKeyOf.get(key);
        const path = songId !== undefined ? pathOf.get(songId) : undefined;
        if (at === null) { unmapped.push({ kind: 'tombstone-without-time', key }); continue; }
        if (!path) { unmapped.push({ kind: 'tombstone-unmapped', key }); continue; }
        const stem = tombstoneFileStem(path);
        if (tombStems.has(stem)) continue;
        tombStems.add(stem);
        tomb.push({ stem, doc: newTombstone(path, at) });
    }

    if (asArray(library.collections).length) notes.push('collections are ignored (decided): nothing of them is carried');
    return { setlists, recents, pins, tombstones: tomb, songPins, unmapped, warnings, notes };
}

/** The dry-run report: counts and plain lines, from the plan. Pure. */
export function describeRecordsMigration(plan) {
    const entries = asArray(plan?.setlists).reduce((n, s) => n + s.doc.entries.length, 0);
    const counts = {
        setlists: asArray(plan?.setlists).length, setlistEntries: entries, recents: plan?.recents ? plan.recents.doc.entries.length : 0,
        pins: asArray(plan?.pins).length, songPins: asArray(plan?.songPins).length, tombstones: asArray(plan?.tombstones).length,
        unmapped: asArray(plan?.unmapped).length, warnings: asArray(plan?.warnings).length,
    };
    const plural = (n, w, many = `${w}s`) => `${n} ${n === 1 ? w : many}`;
    const lines = [
        `${plural(counts.setlists, 'setlist')} with ${plural(counts.setlistEntries, 'entry', 'entries')} would be written under _library/setlists.`,
        `${plural(counts.recents, 'recent open')} would be written to one device file under _library/recents.`,
        `${plural(counts.pins, 'pin')} would be written under _library/pins.`,
        `${plural(counts.songPins, 'pinned song')} would be marked in their song.json.`,
        `${plural(counts.tombstones, 'tombstone')} would be written under _library/tombstones.`,
    ];
    if (counts.unmapped) lines.push(`${plural(counts.unmapped, 'record')} could not be carried and would stay only in library.json.`);
    if (counts.warnings) lines.push(`${plural(counts.warnings, 'score')} have no known hash yet (their entries carry a path only).`);
    lines.push('library.json is not changed or removed.');
    return { counts, lines };
}

/**
 * Writes the planned files to `store`, then reads each back and compares. Only creates: a readable file that is already there is left
 * (`existing`), one that cannot be read is reported in `unreadable` and never replaced. Returns
 * { written: [path], existing: [path], unreadable: [{ path, problems }], failed: [{ path, error }], verified: boolean, mismatches: [path] }.
 * `verified` is true when every written and existing planned file reads back as planned (existing ones are only checked to be readable).
 */
export async function runRecordsMigration(store, plan) {
    const report = { written: [], existing: [], unreadable: [], failed: [], mismatches: [], verified: false };
    const planned = [];
    for (const [kind, items] of [['setlist', plan.setlists], ['pin', plan.pins], ['tombstone', plan.tombstones]]) {
        for (const { stem, doc } of items) planned.push({ kind, stem, doc });
    }
    if (plan.recents) planned.push({ kind: 'recents', stem: plan.recents.stem, doc: plan.recents.doc });

    for (const { kind, stem, doc } of planned) {
        const path = recordPath(kind, stem);
        try {
            checkStorePath(path);
            const stored = await readRecord(store, kind, stem);
            if (stored) {
                if (!stored.doc || stored.readOnly) report.unreadable.push({ path, problems: stored.problems }); else report.existing.push(path);
                continue;
            }
            try {
                await store.write(path, new TextEncoder().encode(KINDS[kind].serialize(doc)), { ifVersion: null });
                report.written.push(path);
            } catch (err) {
                if (!(err instanceof ConflictError)) throw err;
                const now = await readRecord(store, kind, stem);          // another writer created it first
                if (now && now.doc && !now.readOnly) report.existing.push(path); else report.unreadable.push({ path, problems: now ? now.problems : ['vanished'] });
            }
        } catch (err) {
            report.failed.push({ path, error: err.message });
        }
    }
    for (const { songId, path } of asArray(plan.songPins)) {
        const file = `${path}/song.json`;
        try {
            const stored = await readSongJson(store, path);
            if (stored && (!stored.doc || stored.readOnly)) { report.unreadable.push({ path: file, problems: stored.problems }); continue; }
            if (stored && stored.doc.pinned !== undefined) { report.existing.push(file); continue; }
            await updateSongJson(store, path, (d) => { d.pinned = true; });
            report.written.push(file);
        } catch (err) {
            if (err instanceof JsonDocError) report.unreadable.push({ path: file, problems: ['unreadable'] });
            else report.failed.push({ path: file, error: err.message, songId });
        }
    }

    // Read everything back.
    for (const path of report.written) {
        try {
            if (path.endsWith('/song.json')) {
                const s = await readSongJson(store, path.slice(0, -'/song.json'.length));
                if (!s?.doc || s.doc.pinned !== true) report.mismatches.push(path);
                continue;
            }
            const item = planned.find((p) => recordPath(p.kind, p.stem) === path);
            const stored = await readRecord(store, item.kind, item.stem);
            if (!stored?.doc || stored.problems.length || !same(stored.doc, item.doc)) report.mismatches.push(path);
        } catch { report.mismatches.push(path); }
    }
    for (const path of report.existing) {
        if (path.endsWith('/song.json')) continue;
        const item = planned.find((p) => recordPath(p.kind, p.stem) === path);
        if (!item) continue;
        const { records } = await listRecords(store, item.kind);
        if (!records.some((r) => r.path === path)) report.mismatches.push(path);
    }
    report.verified = report.failed.length === 0 && report.mismatches.length === 0 && report.unreadable.length === 0;
    return report;
}
