// storage/unmappedFiles.js
// Stage 5, part 1: what in a song folder is not mapped, and what the app may suggest about it. Pure: it only reads the output of
// reconcile (songFolderReconcile.js) and of the runtime merge (songFolderMerge.js) plus data the caller injects, and returns lists.
// Nothing here reads a file, hashes audio, parses audio tags, writes, moves or deletes. Nothing calls it yet (unwired).
//
// Plan: "Files that are not mapped". Classification as the plan's table (reconcile's `fileKind`): audio with no role is unmapped until
// assigned; any other non-score file is "other" (the upkeep scan lists it, upkeepScan.js); a song.json entry whose file is gone is missing;
// a missing file whose size matches an unmapped file is offered as a "relink" candidate (renamed or moved); a file above song level
// (`Artist/Album/`) is Unfiled.
//
// Suggestions are data for the interface to word; they are never applied. Each is { roles: [...], reason, strength } with
// strength 'strong' (a name or tag says so) or 'weak' (only the length agrees). Reasons: 'filename', 'tag-title', 'duration-matches-length',
// 'duration-differs-from-length'. A suggestion for a stem carries `instrument`.
//
// Injected data (all optional, keyed by the file's path relative to the song folder; for Unfiled files by full path):
//   durations { [rel]: seconds }      tags { [rel]: { title, artist, album, duration } }      length   the song's length in seconds
// Choices (the option that changes less behaviour):
//  - Duration tolerance: within max(3 s, 2 %) of the song's length matches; more than 10 % away is "differs"; in between says nothing.
//  - A relink candidate needs a size on the missing entry (a song.json source written by the app has one); with none, there is no candidate.
//  - Text files (.txt .abc .atex) above song level are Unfiled scores like any other score.
import { AUDIO_EXTENSIONS, fileKind } from './songFolderReconcile.js';
import { foldName } from './layoutNames.js';

const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
const parentOf = (path) => { const i = path.lastIndexOf('/'); return i < 0 ? '' : path.slice(0, i); };
const stemOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(0, i) : name; };
const extOf = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? name.slice(i + 1).toLowerCase() : ''; };
const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : null);
export const TEXT_EXTENSIONS = Object.freeze(['txt', 'abc', 'atex']);

const WORDS = [
    { re: /(^|[^a-z])backing([^a-z]|$)/, roles: ['backing'] },
    { re: /(^|[^a-z])original([^a-z]|$)/, roles: ['original'] },
    { re: /(^|[^a-z])drums?([^a-z]|$)/, roles: ['stem'], instrument: 'drums' },
    { re: /(^|[^a-z])bass([^a-z]|$)/, roles: ['stem'], instrument: 'bass' },
    { re: /(^|[^a-z])vocals?([^a-z]|$)/, roles: ['stem'], instrument: 'vocals' },
    { re: /(^|[^a-z])stems?([^a-z]|$)/, roles: ['stem'] },
];

/** What the file name says: [{ roles, instrument? }] (a name can say "backing" and "drums"). */
export function nameHints(name) {
    const s = foldName(stemOf(baseName(name)));
    return WORDS.filter((w) => w.re.test(s)).map((w) => ({ roles: w.roles, ...(w.instrument ? { instrument: w.instrument } : {}) }));
}

/** The instrument a file name names for a stem ('drums', 'bass', 'vocals'), or null. */
export const instrumentFromName = (name) => nameHints(name).find((h) => h.instrument)?.instrument ?? null;

// What a sync tool leaves when two devices changed a file: Syncthing "Song.sync-conflict-20240131-101500-ABC1234.gp5", Dropbox "Song (Name's conflicted
// copy 2024-01-31).gp5", Google Drive and others "Song (1).gp5". They are shown as unmapped files for the person to keep or remove, never merged.
const SYNC_CONFLICT = /\.sync-conflict-\d{8}-\d{6}(?:-[A-Z0-9]+)?(?=\.[^./]+$|$)/i;
const DROPBOX_CONFLICT = / \([^()]*conflicted copy[^()]*\)(?=\.[^./]+$|$)/i;

/** True when `name` looks like a provider's or a file manager's second copy: "Song (1).flac", "Song - Copy.flac", "conflicted copy", Syncthing's "sync-conflict". */
export function looksLikeCopy(name) {
    return /\(\d+\)(\.[^./]+)?$/.test(name) || / - copy(\s\(\d+\))?(\.[^./]+)?$/i.test(name) || /conflicted copy/i.test(name) || SYNC_CONFLICT.test(name);
}
/** "Song (1).flac" -> "Song.flac" (the name the copy was made from), or null when the name is not of that form. */
export function copyOriginalName(name) {
    if (SYNC_CONFLICT.test(name)) return name.replace(SYNC_CONFLICT, '');
    if (DROPBOX_CONFLICT.test(name)) return name.replace(DROPBOX_CONFLICT, '');
    const m = /^(.*?)(?: \(\d+\)| - copy(?: \(\d+\))?)(\.[^./]+)?$/i.exec(name);
    return m ? `${m[1]}${m[2] || ''}` : null;
}

/** The part of an audio name that stays when instrument words, numbers and punctuation are taken away; files sharing it belong together. */
function groupBase(name) {
    const s = foldName(stemOf(baseName(name))).replace(/\(\d+\)/g, ' ').replace(/[_\-.,\d]+/g, ' ');
    return s.replace(/\b(backing|original|drums?|bass|vocals?|stems?|guitar|gtr|keys|piano|other|mix|track|part)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Suggestions for one audio file. `meta` is { durations, tags, length, title }. Never applied. */
export function suggestForAudio(name, meta = {}) {
    const out = [];
    for (const h of nameHints(name)) out.push({ roles: h.roles, ...(h.instrument ? { instrument: h.instrument } : {}), reason: 'filename', strength: 'strong' });
    const tag = meta.tags?.[name];
    if (tag?.title && meta.title && foldName(tag.title).trim() === foldName(meta.title).trim()) out.push({ roles: ['original', 'alternate'], reason: 'tag-title', strength: 'weak' });
    const dur = num(meta.durations?.[name]) ?? num(tag?.duration), len = num(meta.length);
    if (dur && len) {
        const diff = Math.abs(dur - len);
        if (diff <= Math.max(3, len * 0.02)) out.push({ roles: ['original', 'backing'], reason: 'duration-matches-length', strength: 'weak' });
        else if (diff > len * 0.1) out.push({ roles: ['alternate'], reason: 'duration-differs-from-length', strength: 'weak' });
    }
    return out;
}

/**
 * Groups of audio files that look like parts of one set: the same name once instrument words and numbers are removed, and (when the
 * durations are known) the same duration within 1 %. A group of files that all name an instrument may have an empty base.
 * Returns [{ base, files, sameDuration: true | null }] with null meaning the durations were not supplied.
 */
export function similarGroups(names, { durations = {}, tags = {} } = {}) {
    const byBase = new Map();
    for (const n of names) {
        const base = groupBase(n);
        const instr = !!instrumentFromName(n) || nameHints(n).some((h) => h.roles.includes('stem'));
        if (!base && !instr) continue;
        (byBase.get(base) || byBase.set(base, []).get(base)).push(n);
    }
    const out = [];
    for (const [base, files] of byBase) {
        if (files.length < 2) continue;
        const ds = files.map((f) => num(durations[f]) ?? num(tags[f]?.duration));
        if (ds.every(Boolean)) {
            const lo = Math.min(...ds), hi = Math.max(...ds);
            if (hi - lo > hi * 0.01) continue;
            out.push({ base, files: [...files].sort(), sameDuration: true });
        } else out.push({ base, files: [...files].sort(), sameDuration: null });
    }
    return out.sort((a, b) => (a.files[0] < b.files[0] ? -1 : 1));
}

/**
 * Classifies the unmapped files of one song (or book) folder.
 * @param input.root    the folder's entry of `reconcile(...).roots`
 * @param input.view    its `buildSongView`/`loadSongView` view (ignored files and mapped audio are already taken out of `view.unmapped`)
 * @param input.unfiled optional `reconcile(...).unfiled`, so a missing file can be matched with an Unfiled file of the same size
 * @param input.meta    { durations, tags, length } injected, see the header
 */
export function classifyUnmapped({ root, view, unfiled = [], meta = {} }) {
    const byRel = new Map(root.files.map((f) => [f.rel, f]));
    const mm = { ...meta, title: meta.title ?? view.title };
    const audio = view.unmapped.audio.map((rel) => {
        const f = byRel.get(rel) || {};
        const flags = [];
        if (looksLikeCopy(rel)) {
            flags.push('looks-like-a-copy');
            const orig = copyOriginalName(rel);
            if (orig && byRel.has(orig)) flags.push('copy-of-existing-file');
        }
        return { rel, path: `${root.path}/${rel}`, size: f.size ?? null, modifiedTime: f.modifiedTime ?? null, suggestions: suggestForAudio(rel, mm), flags };
    });
    const groups = similarGroups(view.unmapped.audio, meta);
    const other = view.unmapped.other.map((rel) => ({ rel, path: `${root.path}/${rel}`, size: byRel.get(rel)?.size ?? null, modifiedTime: byRel.get(rel)?.modifiedTime ?? null }));

    // missing: a song.json entry whose file is gone. The size comes from the entry itself (the view keeps every source).
    const sourceOf = (path) => {
        for (const r of view.recordings) for (const s of r.sources) if (s.type === 'file' && s.path === path) return s;
        return null;
    };
    const audioUnfiled = unfiled.filter((u) => AUDIO_EXTENSIONS.includes(extOf(u.path)));
    const missing = view.missing.map((m) => {
        const src = sourceOf(m.path);
        const size = typeof src?.size === 'number' ? src.size : null;
        const relink = size === null ? [] : [
            ...audio.filter((a) => a.size === size).map((a) => ({ where: 'in-folder', rel: a.rel, path: a.path, size, needsMove: false })),
            ...audioUnfiled.filter((u) => u.size === size).map((u) => ({ where: 'unfiled', rel: baseName(u.path), path: u.path, size, needsMove: true })),
        ];
        return { recording: m.recording, path: m.path, size, sha256: src?.sha256 ?? null, relink, ambiguous: relink.length > 1, relinkReason: size === null ? 'no-size-recorded' : relink.length ? null : 'no-file-of-that-size' };
    });
    const missingSync = view.problems.filter((p) => p.code === 'sync-file-unreadable' && p.detail === 'missing' && p.file).map((p) => ({ file: p.file }));
    return {
        path: root.path, audio, other, groups, missing, missingSync,
        counts: { audio: audio.length, other: other.length, missing: missing.length + missingSync.length, total: audio.length + other.length + missing.length + missingSync.length },
    };
}

/**
 * The Unfiled list from `reconcile(...).unfiled`: audio and scores above song level, each with the songs of its own folder it may belong
 * to (the file name contains the song's title or the other way round; a suggestion, never applied). Other files above song level (and text
 * files) are not listed here: the upkeep scan lists them.
 */
export function classifyUnfiled(reconciled, { meta = {} } = {}) {
    const songsByDir = new Map();
    for (const r of reconciled.roots) {
        if (r.kind === 'both-markers' || r.hidden) continue;
        const dir = parentOf(r.path);
        (songsByDir.get(dir) || songsByDir.set(dir, []).get(dir)).push(r.path);
    }
    const items = [];
    let otherCount = 0;
    for (const u of reconciled.unfiled) {
        const name = baseName(u.path), kind = fileKind(name);
        const listed = kind === 'audio' || kind === 'score';
        if (!listed) { otherCount++; continue; }
        const stem = foldName(stemOf(name));
        const suggestedSongs = [];
        for (const p of songsByDir.get(u.dir) || []) {
            const title = foldName(baseName(p));
            if (title.length >= 3 && (stem.includes(title) || (stem.length >= 3 && title.includes(stem)))) suggestedSongs.push({ song: p, reason: 'name-matches-title' });
        }
        items.push({
            path: u.path, name, dir: u.dir, size: u.size, kind: kind === 'audio' ? 'audio' : 'score',
            modifiedTime: reconciled.state?.table?.[u.path]?.modifiedTime ?? null,
            suggestions: kind === 'audio' ? suggestForAudio(u.path, { ...meta, tags: meta.tags, durations: meta.durations }) : [],
            suggestedSongs, songsInFolder: [...(songsByDir.get(u.dir) || [])].sort(),
        });
    }
    items.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { items, otherCount, counts: { audio: items.filter((i) => i.kind === 'audio').length, scores: items.filter((i) => i.kind === 'score').length } };
}
