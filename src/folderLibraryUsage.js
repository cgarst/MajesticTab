// folderLibraryUsage.js
// What the folder library store holds, for the storage diagram in Settings and the backup card. Pure: it takes a store listing
// ([{ path, size }]) and the listed songs, so it runs under node. Nothing is read or written here.
const AUDIO = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|webm)$/i;

/** Bytes by kind for the storage diagram: audio files, sound fonts, the Classical tab archive, and everything else (scores, packs, books, records) as tabs. */
export function libraryUsage(entries = []) {
    const out = { tabs: 0, audio: 0, fonts: 0, classtab: 0 };
    for (const e of entries) {
        const size = Number(e.size) || 0;
        if (e.path.startsWith('soundfonts/') || e.path.startsWith('_library/soundfonts/')) out.fonts += size;   // the earlier place and the folder library's own (librarySettings.js)
        else if (e.path.startsWith('classtab/')) out.classtab += size;
        else if (AUDIO.test(e.path)) out.audio += size;
        else out.tabs += size;
    }
    return out;
}

/** The counts the backup card shows: songs (books are not songs), tabs (scores of those songs), files and bytes of the whole store. */
export function libraryCounts(entries = [], views = []) {
    const songs = views.filter((v) => v.kind !== 'book');
    return {
        songs: songs.length,
        tabs: songs.reduce((n, v) => n + (v.scores?.length || 0), 0),
        files: entries.length,
        bytes: entries.reduce((n, e) => n + (Number(e.size) || 0), 0),
    };
}

const KIND_INDEX = { tabs: 0, audio: 1, fonts: 2, classtab: 3 };   // the colours of the storage diagram (storageUsageCore USAGE_KINDS)

/**
 * Every file on this device as one row, biggest first (the files of a stem set are one row), for "Show largest files". `remove` is what Delete does:
 * { op, path, req } for folderLibrary.housekeep, { font: id } for a sound font, or null where this list offers no delete (a book's PDF, which has its own
 * menu that names the songs made from it, a file nothing claims, the Classical tab archive). Records (song.json, mappings) are not listed.
 * @param entries [{ path, size }] this device's library store listing; @param views the library's song and book views
 */
export function libraryFileRows(entries = [], views = [], { fonts = [], classtab = [] } = {}) {
    const sizes = new Map(entries.map((e) => [e.path, Number(e.size) || 0]));
    const claimed = new Set();
    const rows = [];
    const add = (kind, name, owner, paths, remove) => {
        const here = [...new Set(paths)].filter((p) => sizes.has(p) && !claimed.has(p));
        if (!here.length) return;
        for (const p of here) claimed.add(p);
        const bytes = here.reduce((n, p) => n + sizes.get(p), 0);
        if (bytes) rows.push({ kind, index: KIND_INDEX[kind], name, owner, bytes, remove });
    };
    const base = (p) => p.slice(p.lastIndexOf('/') + 1);
    const ownerOf = (v) => (v.path.startsWith('Custom Music/') || !v.artist ? v.path.slice(0, v.path.lastIndexOf('/')) + ` / ${v.title}` : `${v.artist} - ${v.title}`);
    for (const v of views) {
        const owner = ownerOf(v);
        const full = (rel) => `${v.path}/${rel}`;
        if (v.kind === 'book') {
            for (const rel of v.pdfs || []) add('tabs', base(rel), `Book: ${owner}`, [full(rel)], null);
            continue;
        }
        const op = (name, req) => ({ op: name, path: v.path, req: { ...req, confirmed: true } });
        for (const r of v.recordings || []) {
            if (r.stemGroup) {
                const dir = `${full(r.stemGroup.dir)}/`;
                const files = entries.filter((e) => e.path.startsWith(dir) && !e.path.endsWith('.json')).map((e) => e.path);
                add('audio', `${r.stemGroup.dir} (${r.stemGroup.stems.length} stems)`, owner, files, op('removeRecording', { recordingId: r.id }));
                continue;
            }
            for (const s of r.sources || []) if (s.type === 'file' && s.path) add('audio', base(s.path), owner, [full(s.path)], op('removeAudio', { recordingId: r.id }));
        }
        for (const rel of v.unmapped?.audio || []) add('audio', base(rel), owner, [full(rel)], op('removeUnmapped', { rels: [rel] }));
        for (const s of v.scores || []) {
            for (const src of s.sources || []) {
                if (src.kind === 'pack') add(AUDIO.test(src.pack) ? 'audio' : 'tabs', base(src.pack), owner, [full(src.pack)], op('removePacks', { rels: [src.pack] }));
                else if (src.path && src.kind !== 'book') add('tabs', base(src.path), owner, [full(src.path)], op('removeScores', { scoreIds: [s.sha256 || s.folder] }));
            }
        }
    }
    for (const f of fonts) {
        const paths = entries.filter((e) => e.path.startsWith(`_library/soundfonts/${f.id}.`) && !e.path.endsWith('.json')).map((e) => e.path);
        add('fonts', f.name, '', paths, { font: f.id });
    }
    for (const e of entries) {
        if (claimed.has(e.path) || e.path.startsWith('_library/') || e.path.startsWith('classtab/') || /\.json$/i.test(e.path)) continue;
        add(AUDIO.test(e.path) ? 'audio' : 'tabs', base(e.path), e.path.slice(0, Math.max(0, e.path.lastIndexOf('/'))), [e.path], null);
    }
    for (const c of classtab) if (c.size) rows.push({ kind: 'classtab', index: KIND_INDEX.classtab, name: c.name || 'Classical tab archive', owner: '', bytes: c.size, remove: null });
    return rows.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
}
