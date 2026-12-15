// bulkImportTool.js
// Bulk import page in Tools: choose a folder, and every tab file in it (subfolders included) is paired with a song.
//   1. Pairing: "Artist - Song.ext", Artist/Album/Song.ext (a track number before the song is ignored), or the metadata
//      inside a Guitar Pro file; Auto picks per file (see pairing.js).
//   2. Suggestions: each pairing is looked up in the library, then on MusicBrainz (one request at a time, as MusicBrainz asks;
//      the rows fill in while it runs).
//   3. Fixing: any row can be changed by searching MusicBrainz, imported as custom music (typed names, no MusicBrainz data;
//      MusicBrainz is always tried first, and a switch makes custom music the answer when nothing matches), or left out.
//   4. Album tabs: a PDF that is a whole album's tab book (named for the album, or a "tab book") is paired with an album instead
//      (MusicBrainz release groups) and imported as the album's tab book. Any row can be switched between the two.
//   4b. Several files for one song: the best stays checked, the rest are left out with a note (markSiblings).
//   5. Import: each paired file is stored and attached to its song (an existing library song, or a new one from the match), or to
//      its album. A switch leaves out files whose song or album already has a tab.
//   6. Already imported (dedupe.js): a file whose exact bytes are anywhere in the library is not offered, whatever its name,
//      nor is a pack with the file name and size of one the library has.
//      A changed version of a tab or pack its song has (same file name, other content) is offered as a replacement, unchecked.
//   Audio files: a second mode on the same page (audioImport.js) matches a folder of audio files to songs already in the library.
// The page's state lives in this module, so leaving Tools while the lookups run does not lose them.

import { readMpak } from '../mpak.js';
import { lookupMusicBrainzByIds } from '../musicbrainz.js';
import { detectFileMetadata } from '../utils/tuningUtils.js';
import { showToast } from '../utils/toast.js';
import { STRATEGIES, pairFile, pairFromPack, coversTitle, baseNameOf, normName, sameArtist, sameTitle, looksLikeAlbumBook, VIA_LABEL, sameAlbum } from './pairing.js';
import { lookup, lookupAlbum, searchSongs, searchAlbums, normKey, resolveAlbumTracklist, matchTrack, findReadingInLibrary } from './matcher.js';
import { canPickFolder, pickFilesOnly, pickAndScanFolder } from './scanFolder.js';
import { renderAudioImport, audioImportReadout, onAudioImportChange } from './audioImport.js';
import { packAdds, describeAdds } from './packContribution.js';
import { libraryHashes, libraryPacks, packFolderOf, songHolds, changedTab, changedPack } from './dedupe.js';
import { getFolderLibrary } from '../folderLibraryPath.js';
import { customFoldersList } from '../pathMoveDialog.js';
import { sha256 } from '../mpak/core/index.js';

const folderLib = async () => { const { getFolderLibrary } = await import('../folderLibraryPath.js'); const lib = getFolderLibrary(); return lib?.enabled ? lib : null; };
async function librarySongs() {
    const { folderLibrarySongs } = await import('../folderLibrarySongs.js');
    return (await folderLibrarySongs()) ?? [];
}
/** The library song a song description is, by title and artist, or null. */
async function matchInLibrary(info) {
    const songs = state.songs.length ? state.songs : await librarySongs();
    return songs.find((s) => !s.isCustom && sameTitle(s.title, info?.title) && sameArtist(s.artist, info?.artist) && (!info?.album || !s.album || sameTitle(s.album, info.album))) || null;
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const STRATEGY_LABEL = {
    auto: 'Automatic',
    'artist-song': 'Artist - Song',
    folders: 'Artist/Album/Song',
    metadata: 'Guitar Pro file data'
};
const STRATEGY_HELP = {
    auto: 'Each file is paired by the best thing it gives: two folders (Artist/Album), then “Artist - Song” in the name, then the data inside a Guitar Pro file.',
    'artist-song': 'Files are named like “Artist - Song.gp5”. A track number or “(tab)” in front or behind is ignored.',
    folders: 'Files sit in an artist folder and an album folder, like Artist/Album/03 Song.gp5. The two folders above each file are used, and a track number in front of the song is ignored.',
    metadata: 'The title, artist and album written inside each Guitar Pro file. PDF and text files carry none.'
};

const state = {
    phase: 'setup', // 'setup' | 'scanning' | 'review' | 'importing'
    strategy: 'auto',
    rootName: '',
    foundCount: 0,
    rows: [],
    filter: 'all', // 'all' | 'attention'
    customAll: false, // every file is imported as custom music without MusicBrainz lookup
    customFallback: false, // a file nothing matched is imported as custom music
    customFolder: '', // optional Custom Music subfolder for custom imports
    skipExisting: true, // a tab file whose song already has a tab, and a pack that adds nothing, are left out
    openId: null, // the row whose search panel is open
    lookingUp: false,
    summary: '',
    preparing: false, // Import was clicked and the run is not counted yet
    importController: null,
    importDone: 0,
    importTotal: 0,
    songs: [], // library songs, for matching and for finding a song again
    held: new Map(), // sha256 -> the library song or book holding those bytes
    packs: new Map(), // the library's packs by name and size (dedupe.js)
    knownArtists: new Map(), // artists the library and the chosen folder's folder names suggest, for files that name none
    controller: null,
    scanController: null
};
const listeners = new Set();
const notify = (id) => listeners.forEach((cb) => { try { cb(id); } catch (e) { console.error('[Bulk import]', e); } });

/** Readout for the Tools row. */
export function bulkImportReadout() {
    if (state.preparing) return 'Preparing';
    if (state.phase === 'importing') return `${Math.min(state.importDone + 1, state.importTotal)} of ${state.importTotal}`;
    if (state.phase === 'review' && state.lookingUp) {
        const done = state.rows.filter((r) => r.stage === 'done').length;
        return `${done} of ${state.rows.length}`;
    }
    return audioImportReadout();
}
onAudioImportChange(() => {
    const el = document.querySelector('[data-read="bulkimport"]');
    if (el && el.textContent !== bulkImportReadout()) el.textContent = bulkImportReadout();
});
listeners.add(() => {
    const el = document.querySelector('[data-read="bulkimport"]');
    if (el && el.textContent !== bulkImportReadout()) el.textContent = bulkImportReadout();
});

// --- Rows ------------------------------------------------------------------------------------------------------------

/** What a row is, for the page: ready (will be imported), attention (needs a look), or left out. */
function verdict(row) {
    if (row.imported) return 'done';
    if (row.same) return 'same';
    if (row.stage === 'error' && !row.manual) return 'attention';
    if (row.stage !== 'done' && !row.manual) return 'wait';
    if (!row.pick) return 'attention';
    if (row.addsPending) return 'wait'; // what a pack adds is still being worked out: not yet "already has a tab" or ready
    // Replacing a tab the library has is never the default: only the row's own check takes it
    if (row.replaces) return row.forced && !row.excluded ? 'ready' : 'changed';
    if (state.skipExisting && !row.forced && (row.entry.ext === 'mpak' && row.adds ? row.adds.total === 0 : row.hadTab)) return 'have';
    if (row.excluded) return 'out';
    // A guess is not imported until the person has looked at it (checked it, or chosen a song)
    return row.status === 'maybe' && !row.manual && !row.confirmed ? 'attention' : 'ready';
}
const statusText = (row) => {
    const text = baseStatusText(row);
    return row.kind === 'album' && row.pick && !row.imported && row.stage === 'done' && !['have', 'same'].includes(verdict(row)) ? `Album tab · ${text}` : text;
};
const baseStatusText = (row) => {
    if (row.imported === 'done') return 'Imported';
    if (row.imported === 'skipped') return row.note || 'Already added';
    if (row.imported === 'error') return row.note || 'Could not import';
    if (row.stage === 'queued') return 'Waiting';
    if (row.stage === 'working') return 'Looking up…';
    if (row.stage === 'error') return 'Lookup failed';
    if (row.addsPending && row.pick) return 'Checking the pack…';
    if (row.same) return 'Already imported';
    if (row.dupOf && row.excluded && !row.forced && row.hash && row.dupOf.hash === row.hash) return `Same file as ${row.dupOf.entry.name}`;
    if (verdict(row) === 'changed') return `Changed · check to replace your ${row.replaces.pack ? 'pack' : 'tab'}`;
    if (row.replaces) return `Replaces your ${row.replaces.pack ? 'pack' : 'tab'}`;
    if (row.dupOf && row.excluded && !row.forced) return `Same song as ${row.dupOf.entry.name}`;
    if (verdict(row) === 'have') return row.entry.ext === 'mpak' && row.adds ? 'Nothing new in it' : row.kind === 'album' ? 'Album already has a tab book' : 'Already has a tab';
    if (row.entry.ext === 'mpak' && row.adds?.total && row.status !== 'maybe') return describeAdds(row.adds);
    if (row.pick?.source === 'custom') return 'Custom music';
    if (row.manual && row.pick) return 'Chosen by you';
    if (!row.pick) return row.parsed ? 'No match' : 'No pairing';
    return { library: 'In your library', match: 'Matched', maybe: 'Check this', custom: 'Custom music' }[row.status] || '';
};

// --- What a pack would add --------------------------------------------------------------------------------------------

/** The library song a pick points at, or null when importing it would create the song. Does not create anything. */
function knownSong(pick) {
    if (!pick) return null;
    if (pick.source === 'custom') {
        return state.songs.find((s) => s.isCustom && sameTitle(s.title, pick.title) && sameTitle(s.album, pick.album)) || null;
    }
    return state.songs.find((s) => (pick.songId && s.id === pick.songId) || (pick.recordingMbid && s.recordingMbid === pick.recordingMbid)
        || (sameTitle(s.title, pick.title) && sameArtist(s.artist, pick.artist) && (!pick.album || sameTitle(s.album, pick.album)))) || null;
}

/**
 * Works out what an .mpak row would add to its song and keeps it on the row (`row.adds`, null when it cannot be told), by what the
 * song folder holds: its scores, the audio of its recordings and their sync.
 */
async function computeAdds(row) {
    if (row.entry.ext !== 'mpak') return;
    const seq = (row.addsSeq = (row.addsSeq || 0) + 1);
    row.addsPending = Boolean(row.pick);
    let adds = null;
    if (row.pick) {
        try {
            const { header } = await readMpak(await row.entry.getFile());
            const song = knownSong(row.pick);
            const holds = songHolds(song ? getFolderLibrary()?.getSong(song.id) : null);
            adds = await packAdds({ manifest: header, song, ...holds });
        } catch (err) {
            console.warn('[Bulk import] Could not tell what', row.entry.path, 'adds:', err);
        }
    }
    if (row.addsSeq === seq) { row.adds = adds; row.addsPending = false; }
}

/** A song that is not on MusicBrainz: the names as the file gave them (or the person typed them), saved as custom music. */
const customPick = (p, kind = 'song') => ({
    kind, source: 'custom', title: p.title || '', artist: p.artist || '', album: kind === 'album' ? (p.album || p.title || '') : (p.album || ''), artistMbid: '', albumMbid: '',
    recordingMbid: '', year: null, length: null, coverUrl: null
});

/** Custom music pick for a row, keeping the file's name intact and using the chosen custom music folder when one is set. */
function customPickFor(row) {
    const p = row.parsed || { artist: '', album: '' };
    const name = baseNameOf(row.entry.name);
    const folder = state.customFolder.trim();
    if (row.kind === 'album') {
        const albumTitle = p.album || name;
        return customPick({ title: albumTitle, artist: p.artist, album: folder || albumTitle }, 'album');
    }
    return customPick({ ...p, title: name, album: folder || p.album || '' }, 'song');
}

/** Does the song (or album) this row would add to already have a tab? A pack is judged by what it would add (computeAdds). */
function markHad(row) {
    markHadTab(row);
    if (row.entry?.ext === 'mpak') computeAdds(row).then(() => notify(row.id)).catch(() => {});
}

// --- Files the library already has ------------------------------------------------------------------------------------

function readHeld() {
    const lib = getFolderLibrary();
    state.held = lib?.enabled ? libraryHashes(lib.listSongs()) : new Map();
    state.packs = libraryPacks(lib?.enabled ? lib.snapshot()?.reconciled.state.table : null);
}

async function hashOf(row) {
    if (row.hash === undefined) {
        try { row.hash = await sha256(new Uint8Array(await (await row.entry.getFile()).arrayBuffer())); } catch { row.hash = null; }
    }
    return row.hash;
}

/** A file's size, without reading it where the entry can say. */
async function sizeOf(entry) {
    try { return entry.size ?? (entry.getSize ? await entry.getSize() : (await entry.getFile()).size); } catch { return null; }
}

/** The library song or book that already has this file: a tab file by its bytes, a pack by its name and size. */
async function holderOf(row) {
    if (row.entry.ext !== 'mpak') return state.held.get(await hashOf(row)) || null;
    row.size = await sizeOf(row.entry);
    const folder = packFolderOf(state.packs, row.entry.name, row.size);
    return folder ? getFolderLibrary()?.getSong(folder) || null : null;
}

/** Is this file already in the library? Then the row shows where it is and is not offered. A pack that differs is judged by what it adds. */
async function checkHeld(row) {
    const view = await holderOf(row);
    row.same = Boolean(view);
    if (!view) return false;
    const book = view.kind === 'book';
    const song = state.songs.find((s) => s.id === view.path);
    const title = book ? (view.bookInfo?.title || view.title) : (song?.title || view.title);
    Object.assign(row, {
        kind: book ? 'album' : 'song', status: 'library', candidates: [], replaces: null, stage: 'done', error: '',
        pick: { source: 'library', kind: book ? 'album' : 'song', songId: book ? '' : view.path, title, artist: song?.artist || view.artist || '', album: song?.album || view.album || '', year: song?.year || '' }
    });
    return true;
}

/** The library song holding every score of a pack, or null. */
function songHoldingPack(row) {
    const hashes = row.packScores || [];
    const view = hashes.length ? state.held.get(hashes[0]) : null;
    if (!view || view.kind === 'book' || !hashes.every((h) => state.held.get(h) === view)) return null;
    return state.songs.find((s) => s.id === view.path) || null;
}

function markHadTab(row) {
    const p = row.pick;
    row.hadTab = false;
    row.replaces = null;
    if (!p) return;
    const song = row.kind !== 'album' && !row.same ? knownSong(p) : null;
    const lib = song ? getFolderLibrary() : null;
    if (lib) {
        row.replaces = row.entry.ext === 'mpak' ? changedPack(lib.snapshot()?.reconciled.state.table, song.id, row.entry.name, row.size)
            : changedTab(lib.getSong(song.id), row.entry.name, row.hash);
    }
    const artist = p.source === 'custom' ? 'Custom Music' : (p.artist || 'Custom Music');
    if (row.kind === 'album') {
        const albumTitle = p.source === 'custom' ? (p.album || p.title) : p.title;
        row.hadTab = state.songs.some((s) => s.isAlbumTabContainer && (s.tabOptions || []).length > 0 && sameArtist(s.artist, artist) && sameTitle(s.album || s.title, albumTitle));
    } else {
        row.hadTab = state.songs.some((s) => !s.isAlbumTabContainer && (s.tabOptions || []).length > 0
            && ((p.songId && s.id === p.songId) || (p.recordingMbid && s.recordingMbid === p.recordingMbid)
                || (sameTitle(s.title, p.title) && sameArtist(s.artist, artist) && (!p.album || sameTitle(s.album, p.album)))));
    }
}

// --- Several files for one song ---------------------------------------------------------------------------------------

const FORMAT_RANK = ['gp', 'gp5', 'gpx', 'gp4', 'gp3', 'mscz', 'pdf', 'txt'];
/** Files of one family compete for a song (a Guitar Pro file and a PDF of it are different tabs and both stay). */
const familyOf = (ext) => (/^(gp[345x]?|mscz)$/.test(ext) ? 'score' : ext === 'pdf' ? 'pdf' : 'text');

/**
 * When several files in the folder go to the same song, the best one stays checked and the others are left out with a note
 * saying which file they lost to (check one to import it anyway). The best is the person's own check, then the format, then
 * the larger file. A row the person has already decided on is not changed.
 */
function markSiblings() {
    const groups = new Map();
    const twins = new Map(); // the same bytes under several names or folders
    const leaveOut = (r, best) => {
        r.dupOf = best;
        if (!r.dupSeen) { r.dupSeen = true; if (!r.forced) r.excluded = true; }
    };
    for (const r of state.rows) r.dupOf = null;
    for (const r of state.rows) {
        if (r.imported || r.same || !r.pick || !r.hash || (r.stage !== 'done' && !r.manual)) continue;
        const first = twins.get(r.hash);
        if (!first) twins.set(r.hash, r);
        else leaveOut(r, first);
    }
    for (const r of state.rows) {
        if (r.dupOf || r.imported || r.same || !r.pick || r.kind === 'album' || r.entry.ext === 'mpak' || (r.stage !== 'done' && !r.manual)) continue;
        const p = r.pick;
        const who = p.songId || p.recordingMbid || [p.artist || 'Custom Music', p.title].map(normName).join('\u0000');
        const key = `${who}\u0001${familyOf(r.entry.ext)}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
    }
    const rank = (r) => { const i = FORMAT_RANK.indexOf(r.entry.ext); return i < 0 ? FORMAT_RANK.length : i; };
    for (const list of groups.values()) {
        if (list.length < 2) continue;
        const best = [...list].sort((a, b) => ((b.forced || b.manual) - (a.forced || a.manual)) || (rank(a) - rank(b)) || ((b.entry.size || 0) - (a.entry.size || 0)) || a.entry.path.localeCompare(b.entry.path))[0];
        for (const r of list) if (r !== best) leaveOut(r, best);
    }
}

function makeRow(entry, i) {
    return { id: `r${i}`, entry, kind: 'song', manualKind: false, hadTab: false, same: false, replaces: null, adds: null, addsSeq: 0, addsPending: false, forced: false, parsed: null, stage: 'queued', status: 'none', pick: null, candidates: [], before: null, excluded: false, confirmed: false, manual: false, imported: '', note: '', error: '' };
}

/** The song written in a pack's manifest ({} when it has none, null when the pack cannot be read). Read once per row. */
async function packSongOf(row) {
    if (row.packSong === undefined) {
        try {
            const { header } = await readMpak(await row.entry.getFile());
            row.packSong = header?.song || {};
            row.packScores = (header?.scores || []).map((x) => x.sha256).filter(Boolean);
        } catch { row.packSong = null; }
    }
    return row.packSong;
}

async function embeddedMeta(entry) {
    if (!/^gp[345x]?$/.test(entry.ext)) return null;
    try { return await detectFileMetadata(await entry.getFile(), entry.name); } catch { return null; }
}

/** Pair one file by the chosen strategy, then look the pairing up. A row the person set by hand is left alone. */
async function resolveRow(row, signal) {
    row.stage = 'working';
    notify(row.id);
    try {
        if (!row.manual && await checkHeld(row)) return;
        if (row.entry.ext === 'mpak') {
            const mpakSong = await packSongOf(row);
            if (!mpakSong) throw new Error('Could not read the pack');
            // The pack names its own song, so that is the pairing; the file name is used only when the manifest has no artist
            row.parsed = pairFromPack(mpakSong)
                || pairFile(row.entry, state.strategy, (mpakSong.title || mpakSong.artist) ? mpakSong : null)
                || (mpakSong.title ? {
                    artist: mpakSong.artist || '',
                    album: mpakSong.album || '',
                    title: mpakSong.title,
                    trackNumber: mpakSong.trackNumber || null,
                    via: 'metadata'
                } : null);
            row.kind = 'song';
            if (state.customAll && !row.manual) {
                if (!row.parsed) row.parsed = { title: baseNameOf(row.entry.name), artist: '', album: '', via: 'file name' };
                row.status = 'custom';
                row.pick = customPickFor(row);
                row.candidates = [];
                row.before = null;
                markHad(row);
                row.stage = 'done';
                return;
            }
            const libMatch = songHoldingPack(row) || await matchInLibrary(mpakSong).catch(() => null);
            if (libMatch && !row.manual) {
                row.status = 'match';
                row.pick = {
                    source: 'library',
                    song: libMatch,
                    songId: libMatch.id,
                    title: libMatch.title,
                    artist: libMatch.artist,
                    album: libMatch.album || '',
                    year: libMatch.year || '',
                    trackNumber: libMatch.trackNumber || null,
                    recordingMbid: libMatch.recordingMbid || mpakSong.recordingMbid || '',
                    artistMbid: libMatch.artistMbid || mpakSong.artistMbid || '',
                    albumMbid: libMatch.albumMbid || mpakSong.albumMbid || ''
                };
                row.candidates = [row.pick];
                takeFallback(row);
                markHad(row);
                row.stage = 'done';
                return;
            }
            if ((mpakSong.recordingMbid || mpakSong.albumMbid) && !row.manual) {
                const mb = await lookupMusicBrainzByIds(mpakSong).catch(() => null);
                if (mb && mb.title) {
                    row.status = 'match';
                    row.pick = {
                        source: 'musicbrainz',
                        title: mb.title,
                        artist: mb.artist || mpakSong.artist || '',
                        album: mb.album || mpakSong.album || '',
                        year: mb.year || mpakSong.year || '',
                        trackNumber: mb.trackNumber ?? mpakSong.trackNumber ?? null,
                        length: mb.length ?? mpakSong.length ?? null,
                        recordingMbid: mb.recordingMbid || mpakSong.recordingMbid || '',
                        artistMbid: mb.artistMbid || mpakSong.artistMbid || '',
                        albumMbid: mb.albumMbid || mpakSong.albumMbid || '',
                        coverUrl: mb.coverUrl || ''
                    };
                    row.candidates = [row.pick];
                    takeFallback(row);
                    markHad(row);
                    row.stage = 'done';
                    return;
                }
            }
            if (!row.parsed) { row.stage = 'done'; row.status = 'none'; row.pick = null; row.candidates = []; return; }
        }
        const meta = row.entry.ext === 'mpak' ? null : (state.strategy === 'artist-song' || state.strategy === 'folders' ? null : await embeddedMeta(row.entry));
        if (!row.parsed) row.parsed = pairFile(row.entry, state.strategy, meta);
        if (!row.parsed) {
            if (state.customAll && !row.manual) row.parsed = { title: baseNameOf(row.entry.name), artist: '', album: '', via: 'file name' };
            else { row.stage = 'done'; row.status = 'none'; row.pick = null; row.candidates = []; return; }
        }
        // A whole album's tab book is paired with an album. A file named only for its album is also how a title track is named,
        // so that one is a song when the library has such a song, and otherwise stays a guess for the person to settle.
        const looks = looksLikeAlbumBook(row.parsed, row.entry);
        let kind = row.manualKind ? row.kind : (looks ? 'album' : 'song');
        if (!row.manualKind && looks === 'weak' && state.songs.some((s) => !s.isAlbumTabContainer && sameArtist(s.artist, row.parsed.artist)
            && sameTitle(s.album, row.parsed.album) && sameTitle(s.title, row.parsed.title))) kind = 'song';
        row.kind = kind;
        if (state.customAll) {
            if (row.manual) return;
            row.status = 'custom';
            row.pick = customPickFor(row);
            row.candidates = [];
            row.before = null;
            markHad(row);
            row.stage = 'done';
            return;
        }
        let found = kind === 'album' ? await lookupAlbum(row.parsed, { songs: state.songs, signal }) : await lookup(row.parsed, { songs: state.songs, signal, knownArtists: state.knownArtists });
        if (kind === 'album' && !row.manualKind && looks === 'weak' && found.status === 'match') found = { ...found, status: 'maybe' };
        if (row.manual) return;
        row.status = found.status;
        row.pick = found.pick;
        row.candidates = found.candidates;
        takeFallback(row);
        markHad(row);
        row.stage = 'done';
    } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') { row.stage = 'queued'; return; }
        console.warn('[Bulk import] Lookup failed for', row.entry.path, err);
        row.stage = 'error';
        row.error = err?.message || 'Lookup failed';
    } finally {
        notify(row.id);
    }
}

/**
 * Files of one album are matched together: one album search and one tracklist fetch resolve every file that reads as one of its
 * tracks, in place of a search for each file. Albums of fewer than three files cost about the same either way and are left to
 * the per-file lookup, as is anything the album did not settle.
 */
const ALBUM_GROUP_MIN = 3;
function groupByAlbum(items) {
    const groups = new Map();
    for (const { row, parsed } of items) {
        if (!parsed?.artist || !parsed.album || looksLikeAlbumBook(parsed, row.entry)) continue;
        const key = `${normKey(parsed.artist)}|${normName(parsed.album)}`;
        if (!groups.has(key)) groups.set(key, { artist: parsed.artist, album: parsed.album, items: [] });
        groups.get(key).items.push({ row, parsed });
    }
    return [...groups.values()].filter((g) => g.items.length >= ALBUM_GROUP_MIN);
}

/** The albums the file and folder names give, with no file read. */
const nameGroups = () => (state.customAll || state.strategy === 'metadata' ? [] : groupByAlbum( // that pairing needs the files read first
    state.rows.filter((r) => !r.manual && !r.imported && r.stage !== 'done' && r.entry.ext !== 'mpak')
        .map((row) => ({ row, parsed: pairFile(row.entry, state.strategy, null) }))));

/** The albums of the packs, from the manifests already read. A song the library already has is left to the per-file lookup. */
async function packGroups() {
    if (state.customAll) return [];
    const items = [];
    for (const row of state.rows) {
        if (row.entry.ext !== 'mpak' || row.manual || row.imported || !row.packSong || songHoldingPack(row)) continue;
        const parsed = pairFromPack(row.packSong);
        if (parsed && !(await matchInLibrary(row.packSong).catch(() => null))) items.push({ row, parsed });
    }
    return groupByAlbum(items);
}

async function settleAlbum(g, signal) {
    let resolved = null;
    try { resolved = await resolveAlbumTracklist(g.artist, g.album, { songs: state.songs, signal }); }
    catch (err) { if (signal.aborted || err?.name === 'AbortError') return; console.warn('[Bulk import] Album lookup failed for', g.artist, g.album, err); }
    if (!resolved || signal.aborted) return;
    // Packs that are parts of one track ("A Change of Seasons" in seven packs) all read as that track, and a pack of two songs reads as one of them: those stay guesses
    const matched = g.items.map(({ row, parsed }) => ({ row, parsed, pick: matchTrack(parsed, resolved) })).filter((m) => m.pick);
    const uses = new Map();
    for (const m of matched) if (m.row.entry.ext === 'mpak') { const k = m.pick.recordingMbid || m.pick.title; uses.set(k, (uses.get(k) || 0) + 1); }
    for (const { row, parsed, pick } of matched) {
        // A row the person has decided on while the lookups ran is left as they set it
        if (row.manual || row.manualKind || row.imported || row.confirmed || row.excluded || row.forced) continue;
        if (await checkHeld(row)) { notify(row.id); continue; }
        const shared = row.entry.ext === 'mpak' && (uses.get(pick.recordingMbid || pick.title) > 1 || !coversTitle(pick.title, parsed.title));
        // A song the library already has, on whatever album, takes the file: the tracklist title also finds names run together
        const named = findReadingInLibrary(parsed, state.songs);
        const known = named || findReadingInLibrary(pick, state.songs);
        const answer = known ? { ...known, status: shared && !named ? 'maybe' : 'library' } : { pick, status: shared ? 'maybe' : 'match', candidates: [pick] };
        Object.assign(row, { parsed, kind: 'song', ...answer, before: null, stage: 'done', error: '' });
        if (known) takeFallback(row);
        markHad(row);
        notify(row.id);
    }
}

/** A lookup that failed (MusicBrainz busy, a dropped connection) is tried again, a little later each time, before the row gives up. */
async function resolveWithRetry(row, signal) {
    for (let attempt = 1; ; attempt++) {
        await resolveRow(row, signal);
        if (row.stage !== 'error' || signal?.aborted || attempt >= 3) return;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
}

/**
 * Each file is looked up as soon as it has been read. Several are in hand at once, so one that is slow to read (still coming
 * down from cloud storage) does not hold up the rest; MusicBrainz requests are queued one at a time whatever asks for them.
 */
const LOOKUPS_AT_ONCE = 4;
async function lookUpRows(signal) {
    const one = async (row) => {
        if (signal.aborted || row.manual || row.imported || row.stage === 'done' || row.stage === 'working') return;
        await resolveWithRetry(row, signal);
    };
    const groupOf = new Map(nameGroups().flatMap((g) => g.items.map(({ row }) => [row, g])));
    const queued = new Set();
    const jobs = [];
    for (const row of state.rows) {
        const g = groupOf.get(row);
        if (!g) jobs.push(() => one(row));
        else if (!queued.has(g)) {
            queued.add(g);
            jobs.push(async () => {
                await settleAlbum(g, signal);
                for (const item of g.items) await one(item.row);
            });
        }
    }
    let next = 0;
    const worker = async () => { while (next < jobs.length && !signal.aborted) await jobs[next++](); };
    await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, worker));
    // A pack names its album inside it, so packs of one album are only known once they have been read
    for (const g of await packGroups()) {
        if (signal.aborted) return;
        await settleAlbum(g, signal);
    }
}

async function runLookups() {
    state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    state.lookingUp = true;
    state.songs = await librarySongs().catch(() => []);
    readHeld();
    const known = new Map();
    const addKnown = (name) => { const key = normKey(name); if (key.length >= 3 && !known.has(key)) known.set(key, name); };
    state.songs.forEach((s) => { if (s.artist && !s.isCustom && s.artist !== 'Unknown Artist') addKnown(s.artist); });
    state.rows.forEach((r) => (r.entry.dirs || []).slice(1).forEach(addKnown));
    state.knownArtists = known;
    notify();
    await lookUpRows(controller.signal);
    if (state.controller === controller) { state.lookingUp = false; state.controller = null; }
    markSiblings();
    notify();
}

function restartLookups() {
    state.controller?.abort();
    for (const row of state.rows) {
        if (row.manual || row.imported) continue;
        Object.assign(row, { stage: 'queued', status: 'none', pick: null, candidates: [], before: null, parsed: null, error: '', excluded: false, confirmed: false, forced: false, hadTab: false, same: false, replaces: null, dupSeen: false, adds: null, addsPending: false });
        if (!row.manualKind) row.kind = 'song';
    }
    runLookups();
}

/** Start from a scan result (the folder picker, and the tests that hand one in). */
export function loadScanResult(result) {
    state.controller?.abort();
    state.rootName = result.rootName;
    state.rows = result.entries.map(makeRow);
    state.phase = 'review';
    state.summary = '';
    state.openId = null;
    state.filter = 'all';
    notify();
    if (state.rows.length) runLookups();
}

// --- Import ----------------------------------------------------------------------------------------------------------

/** The switch changed: rows nothing matched take (or give back) the custom music answer. */
function applyCustomFallback() {
    for (const row of state.rows) {
        if (row.manual || row.imported || row.stage !== 'done') continue;
        if (state.customFallback) takeFallback(row);
        else if (row.before) { row.pick = row.before.pick; row.status = row.before.status; row.before = null; }
        markHad(row);
    }
}

/** With the switch on, a row MusicBrainz gave nothing for, or only a guess, becomes custom music (the guess stays a candidate). A guess at a library song stays. */
function takeFallback(row) {
    if (!state.customFallback || row.manual || !row.parsed?.title || row.before) return;
    if (row.pick && (row.status !== 'maybe' || row.pick.source === 'library')) return;
    row.before = { pick: row.pick, status: row.status };
    row.pick = customPickFor(row);
    row.status = 'custom';
}

/** The "Import everything as custom music" switch changed. */
function applyCustomAll() {
    if (state.customAll) {
        state.controller?.abort();
        state.controller = null;
        state.lookingUp = false;
        let needLocal = false;
        for (const row of state.rows) {
            if (row.manual || row.imported || row.same) continue;
            if (row.stage === 'done') {
                if (!row.before) row.before = { pick: row.pick, status: row.status, candidates: row.candidates };
                row.pick = customPickFor(row);
                row.status = 'custom';
                markHad(row);
            } else {
                row.stage = 'queued';
                row.error = '';
                needLocal = true;
            }
        }
        if (needLocal) runLookups();
        else markSiblings();
        return;
    }
    let needLookup = false;
    for (const row of state.rows) {
        if (row.manual || row.imported || row.same) continue;
        if (row.before) {
            row.pick = row.before.pick;
            row.status = row.before.status;
            if (row.before.candidates) row.candidates = row.before.candidates;
            row.before = null;
            if (state.customFallback) takeFallback(row);
            markHad(row);
        } else if (row.stage === 'done') {
            Object.assign(row, { stage: 'queued', status: 'none', pick: null, candidates: [], before: null, parsed: null, error: '', excluded: false, confirmed: false, forced: false, hadTab: false, same: false, replaces: null, dupSeen: false, adds: null, addsPending: false });
            needLookup = true;
        }
    }
    if (needLookup) runLookups();
    else markSiblings();
}

/** The custom music folder changed: update every non-manual custom row in place without losing focus in the input. */
function applyCustomFolder() {
    const updated = [];
    for (const row of state.rows) {
        if (row.manual || row.imported || row.same || row.stage !== 'done' || row.pick?.source !== 'custom') continue;
        row.pick = customPickFor(row);
        markHad(row);
        updated.push(row.id);
    }
    markSiblings();
    for (const id of updated) notify(id);
}

/** Switch a row between a song and an album's tab book, and look it up again as the other. */
function setKind(row, kind) {
    if (row.kind === kind) return;
    row.kind = kind;
    row.manualKind = true;
    Object.assign(row, { manual: false, excluded: false, confirmed: false, forced: false, hadTab: false, adds: null, addsPending: false, before: null, pick: null, candidates: [], status: 'none', stage: 'queued' });
    notify(row.id);
    resolveRow(row, null);
}

/** One row into the folder library: an album row is a book (a PDF), a song row goes into its song folder (a .mpak kept as it is). 'done' or 'skipped'; throws on a failure. */
export async function importToFolder(lib, row, file) {
    const pick = row.pick;
    const data = new Uint8Array(await file.arrayBuffer());
    if (row.replaces) {
        const { path, rel, pack } = row.replaces;
        let req;
        if (pack) {
            // the scores of the old pack, by their id in it, move to the new pack's
            const now = new Map(((await readMpak(file)).header.scores || []).map((x) => [x.id, x.sha256]));
            const moved = (lib.getSong(path)?.scores || []).flatMap((s) => s.sources.filter((x) => x.kind === 'pack' && x.pack === rel).map((x) => [s.sha256, now.get(x.packScoreId)]))
                .filter(([from, to]) => to && from !== to);
            req = { rel, data, moved };
        } else {
            const meta = await detectFileMetadata(file, file.name).catch(() => null);
            req = { rel, data, tuning: meta?.primaryTuning || null, stringCount: meta?.stringCount || null, hasEmbeddedAudio: meta ? Boolean(meta.hasEmbeddedAudio) : null };
        }
        const out = await lib.replaceScore(path, req, { reread: false });
        if (!out?.ok) throw new Error(out?.reason || 'not replaced');
        return out.changed ? 'replaced' : 'skipped';
    }
    if (row.kind === 'album') {
        const { addBookFile } = await import('../folderLibraryAdd.js');
        const folder = pick.source === 'custom' ? (pick.album || pick.title) : pick.title;
        const out = await addBookFile(file, { artistName: pick.source === 'custom' ? 'Custom Music' : (pick.artist || 'Custom Music'), albumTitle: folder });
        if (!out?.ok) throw new Error(out?.reason === 'not-a-pdf' ? 'Only a PDF can be an album\'s tab book' : (out?.reason || 'not added'));
        return out.created ? 'done' : 'skipped';
    }
    const { songMetaOf } = await import('../folderLibraryAdd.js');
    // The number the file name starts with stands in when the pick has none, for the album the file itself is from. A bare
    // number that may be part of the title (`altTitle`) is not one.
    const read = row.parsed;
    const fileTrack = read && !read.altTitle && (pick.source === 'custom' || (read.album && sameAlbum(read.album, pick.album))) ? read.trackNumber : null;
    const into = pick.songId && lib.getSong(pick.songId) ? { path: pick.songId } : {
        song: songMetaOf(pick.source === 'custom'
            ? { title: pick.title, isCustom: true, folderPath: pick.album || null, trackNumber: fileTrack }
            : { title: pick.title, artist: pick.artist, album: pick.album, year: pick.year, trackNumber: pick.trackNumber ?? fileTrack, mediumNumber: pick.mediumNumber, length: pick.length, recordingMbid: pick.recordingMbid, artistMbid: pick.artistMbid, albumMbid: pick.albumMbid }),
    };
    let req;
    if (row.entry.ext === 'mpak') {
        const header = (await readMpak(file)).header;
        req = { ...into, pack: { name: file.name, data, scoreHashes: (header.scores || []).map((x) => x.sha256).filter(Boolean) } };
    } else {
        const meta = await detectFileMetadata(file, file.name).catch(() => null);
        req = { ...into, scores: [{ name: file.name, data, tuning: meta?.primaryTuning || null, stringCount: meta?.stringCount || null, hasEmbeddedAudio: Boolean(meta?.hasEmbeddedAudio) }] };
    }
    const out = await lib.addMusic(req, { reread: false });   // the tree is read once, after the run
    if (!out?.ok) throw new Error(out?.reason || 'not added');
    return out.added.length || out.pack?.added || out.created ? 'done' : 'skipped';
}

const importingLabel = () => (state.preparing ? 'Preparing…' : `Importing ${state.importDone} of ${state.importTotal}…`);

/** The click: the page shows the run at once, before the wait for a sync in progress and the checks the run starts with. */
function startImport() {
    if (state.phase !== 'review') return;
    const controller = new AbortController();
    Object.assign(state, { phase: 'importing', preparing: true, importController: controller, importDone: 0, importTotal: 0, summary: '' });
    notify();
    runImport(controller).catch((err) => {
        console.error('[Bulk import] Could not import', err);
        if (state.importController !== controller) return;
        endPreparing();
        showToast('Could not import', 'error');
    });
}

/** Back to the review from a run that has imported nothing: cancelled, failed, or with nothing left to do. */
function endPreparing() {
    state.preparing = false;
    state.phase = 'review';
    state.importController = null;
    notify();
}

function cancelImport() {
    state.importController?.abort();
    if (state.preparing) endPreparing();   // at once: a sync being waited for can take a while
}

async function runImport(controller) {
    if (controller.signal.aborted) return;
    // What already has a tab is judged by the library as it is now, before this import adds any
    state.songs = await librarySongs().catch(() => state.songs);
    const lib = await folderLib();
    if (controller.signal.aborted) return;
    readHeld();
    for (const r of state.rows) {
        if (!r.imported && r.stage === 'done') await checkHeld(r);
        if (controller.signal.aborted) return;
    }
    state.rows.forEach((r) => { if (!r.imported) markHadTab(r); });
    markSiblings();
    for (const r of state.rows) {
        if (!r.imported && !r.same && r.entry.ext === 'mpak') await computeAdds(r);
        if (controller.signal.aborted) { notify(); return; }   // this check ended after the page was redrawn
    }
    const todo = state.rows.filter((r) => verdict(r) === 'ready' && !r.imported);
    if (!todo.length) { endPreparing(); return; }
    state.controller?.abort();   // the lookups, which ran on until the run was counted
    state.controller = null;
    state.lookingUp = false;
    state.preparing = false;
    state.importDone = 0;
    state.importTotal = todo.length;
    notify();
    let added = 0;
    let replaced = 0;
    let skipped = 0;
    let failed = 0;
    for (const row of todo) {
        if (controller.signal.aborted) break;
        try {
            const file = await row.entry.getFile();
            if (!lib) throw new Error('This device keeps no library');
            const r = await importToFolder(lib, row, file);   // the same bytes are never added twice
            if (r === 'skipped') { row.imported = 'skipped'; row.note = 'Already added'; skipped++; }
            else if (r === 'replaced') { row.imported = 'done'; replaced++; }
            else { row.imported = 'done'; added++; }
        } catch (err) {
            console.error('[Bulk import] Could not import', row.entry.path, err);
            row.imported = 'error';
            row.note = 'Could not import';
            failed++;
        }
        state.importDone++;
        notify(row.id);
    }
    if (lib) { await lib.refresh().catch(() => {}); state.songs = await librarySongs().catch(() => state.songs); }   // the folders this run made, read once
    state.phase = 'review';
    state.importController = null;
    const parts = [plural(added, 'tab', 'tabs') + ' imported'];
    if (replaced) parts.push(`${replaced} replaced`);
    if (skipped) parts.push(`${skipped} already in the library`);
    if (failed) parts.push(`${failed} failed`);
    if (controller.signal.aborted) parts.unshift('Cancelled');
    state.summary = parts.join(' · ');
    if (added || replaced) {
        window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        showToast(added ? `Imported ${plural(added, 'tab', 'tabs')}` : `Replaced ${plural(replaced, 'tab', 'tabs')}`, 'success');
    }
    notify();
}

// --- The page --------------------------------------------------------------------------------------------------------

function renderTabsImport(container) {
    let alive = true;
    const root = document.createElement('div');
    root.className = 'be-root imp-root';
    container.appendChild(root);
    const searches = new Map(); // row id -> { text, results, busy, error }
    let searchSeq = 0;

    const counts = () => {
        const c = { ready: 0, attention: 0, out: 0, wait: 0, done: 0, have: 0, same: 0, changed: 0 };
        for (const r of state.rows) c[verdict(r)]++;
        return c;
    };

    function suggestionHtml(row) {
        const p = row.pick;
        if (!p) {
            const read = row.parsed ? [row.parsed.artist, row.parsed.title].filter(Boolean).join(' – ') : row.stage === 'done' ? 'Nothing found in the name or the file' : '';
            return `<span class="imp-sugg is-none">${esc(read || 'Not looked up yet')}</span>`;
        }
        const artist = p.source === 'custom' ? 'Custom Music' : (p.artist || 'Custom Music');
        const folder = p.kind === 'album' && p.source !== 'custom' ? '' : (p.kind === 'album' && p.album === p.title ? '' : p.album);
        const sub = [folder, p.year].filter(Boolean).join(' · ');
        return `<span class="imp-sugg">${esc(artist)} – ${esc(p.title)}${sub ? `<span class="imp-sub"> · ${esc(sub)}</span>` : ''}</span>`;
    }

    function searchHtml(row) {
        const s = searches.get(row.id) || {};
        const list = s.results || row.candidates || [];
        const album = row.kind === 'album';
        const text = s.text ?? [row.parsed?.artist, album ? (row.parsed?.album || row.parsed?.title) : (row.parsed?.title || baseNameOf(row.entry.name))].filter(Boolean).join(' ');
        const custom = row.pick?.source === 'custom' ? row.pick
            : { title: album ? (row.parsed?.album || row.parsed?.title || baseNameOf(row.entry.name)) : baseNameOf(row.entry.name), artist: row.parsed?.artist || '', album: state.customFolder.trim() || row.parsed?.album || '' };
        const isPdf = row.entry.ext === 'pdf';
        return `
        <div class="imp-search" data-for="${row.id}">
          ${isPdf ? `<div class="imp-kind" role="group" aria-label="This file is">
            <span class="imp-sub">This file is</span>
            <button type="button" class="ct-text imp-kind-btn" data-act="kind" data-kind="song" aria-pressed="${!album}">One song</button>
            <button type="button" class="ct-text imp-kind-btn" data-act="kind" data-kind="album" aria-pressed="${album}">A whole album’s tab book</button>
          </div>` : ''}
          <div class="imp-search-bar">
            <input type="search" class="form-control form-control-sm" data-act="search-text" value="${esc(text)}" aria-label="Search the MusicBrainz Catalog for this ${album ? 'album' : 'song'}" placeholder="${album ? 'Artist and album' : 'Artist and song'}">
            <button type="button" class="ct-text" data-act="search-go">Search</button>
          </div>
          <div class="imp-results" role="listbox" aria-label="${album ? 'Albums' : 'Songs'} found">
            ${s.busy ? '<p class="ct-sub" role="status">Searching…</p>' : ''}
            ${s.error ? `<p class="ct-error">${esc(s.error)}</p>` : ''}
            ${!s.busy && !s.error && !list.length ? `<p class="ct-sub">Nothing found. Try the ${album ? 'album' : 'song'} name alone, or fewer words.</p>` : ''}
            ${list.map((c, i) => `
              <button type="button" class="imp-result${row.pick && row.pick.source === c.source && sameTitle(row.pick.title, c.title) && sameArtist(row.pick.artist, c.artist) ? ' is-picked' : ''}" role="option" data-act="pick" data-i="${i}">
                <span class="imp-result-main">${esc(c.artist)} – ${esc(c.title)}</span>
                <span class="imp-sub">${esc([c.kind === 'album' ? '' : c.album, c.year, c.source === 'library' ? 'In your library' : ''].filter(Boolean).join(' · '))}</span>
              </button>`).join('')}
          </div>
          <div class="imp-custom">
            <p class="be-option-title">${album ? 'Not in the MusicBrainz Catalog? Import as a custom album tab book' : 'Not in the MusicBrainz Catalog? Import as custom music'}</p>
            <div class="imp-custom-fields">
              <input type="text" class="form-control form-control-sm" data-field="title" value="${esc(custom.title)}" aria-label="${album ? 'Album title' : 'Song title'}" placeholder="${album ? 'Album title' : 'Song title'}" autocomplete="off">
              <input type="text" class="form-control form-control-sm" data-field="artist" value="${esc(custom.artist)}" aria-label="Artist" placeholder="Artist (Custom Music)" autocomplete="off">
              ${album ? '' : `<input type="text" class="form-control form-control-sm" data-field="album" value="${esc(custom.album)}" aria-label="Album or folder" placeholder="Album or folder (optional)" autocomplete="off">`}
            </div>
            <button type="button" class="ct-text" data-act="use-custom">${album ? 'Use as custom album tab' : 'Use as custom music'}</button>
          </div>
          <div class="imp-search-foot"><button type="button" class="ct-text" data-act="close-search">Done</button></div>
        </div>`;
    }

    function rowHtml(row) {
        const v = verdict(row);
        const open = state.openId === row.id;
        const via = row.parsed?.via ? VIA_LABEL[row.parsed.via] : '';
        const busy = state.phase === 'importing';
        return `
        <div class="imp-row is-${v}${open ? ' is-open' : ''}" data-row="${row.id}">
          <div class="imp-line">
            <input type="checkbox" class="form-check-input imp-check" data-act="include" aria-label="Import ${esc(row.entry.name)}" ${v === 'ready' ? 'checked' : ''} ${!row.pick || row.imported || busy || v === 'wait' || v === 'same' ? 'disabled' : ''}>
            <div class="imp-text">
              <span class="imp-file" title="${esc(row.entry.path)}">${esc(row.entry.path)}</span>
              ${suggestionHtml(row)}
            </div>
            <span class="imp-state">${esc(statusText(row))}${via && row.pick && !row.manual && !row.imported && row.status !== 'library' ? ` · from ${esc(via)}` : ''}</span>
            ${row.imported || busy || v === 'same' ? '' : `${row.stage === 'error' ? '<button type="button" class="ct-text imp-retry" data-act="retry">Retry</button>' : ''}<button type="button" class="ct-text imp-change" data-act="change" aria-expanded="${open}">${row.pick ? 'Change' : (row.kind === 'album' ? 'Find album' : 'Find song')}</button>`}
          </div>
          ${open ? searchHtml(row) : ''}
        </div>`;
    }

    function headHtml() {
        const c = counts();
        const total = state.rows.length;
        const parts = [`${plural(total, 'file', 'files')} in ${esc(state.rootName)}`];
        if (c.ready) parts.push(`${c.ready} ready`);
        if (c.attention) parts.push(`${c.attention} need a look`);
        if (c.have) parts.push(`${c.have} already ${c.have === 1 ? 'has a tab' : 'have a tab'}`);
        if (c.same) parts.push(`${c.same} already imported`);
        if (c.changed) parts.push(`${c.changed} changed`);
        if (state.lookingUp) parts.push(`Looking up ${state.rows.filter((r) => r.stage === 'done').length} of ${total}`);
        return parts.join(' · ');
    }

    function customFolderFieldHtml() {
        const lib = getFolderLibrary();
        const folders = lib?.enabled ? customFoldersList(lib) : [];
        return `
        <div class="imp-custom-folder">
          <label class="be-option-text" for="impCustomFolder">
            <span class="be-option-title">Custom music folder</span>
            <input type="text" id="impCustomFolder" class="form-control form-control-sm imp-folder-input" data-act="custom-folder" list="impCustomFolderList" value="${esc(state.customFolder)}" placeholder="Optional (leave blank for file’s folder or top of Custom Music)" autocomplete="off" spellcheck="false">
            <datalist id="impCustomFolderList">${folders.map((f) => `<option value="${esc(f)}"></option>`).join('')}</datalist>
          </label>
        </div>`;
    }

    function setupHtml() {
        const files = pickFilesOnly();
        const can = files || canPickFolder();
        return `
        <p class="ct-sub">Choose ${files ? 'tab files' : 'a folder of tabs'} (Guitar Pro, PDF, text and Music Pack files, subfolders included). Each file is paired with a song, checked against your library and the MusicBrainz Catalog, and shown here for you to look over before anything is imported.</p>
        <fieldset class="imp-strategies">
          <legend class="be-option-title">How the files are named</legend>
          ${STRATEGIES.map((s) => `
            <label class="be-option imp-strategy">
              <input type="radio" class="form-check-input" name="impStrategy" value="${s}" ${state.strategy === s ? 'checked' : ''}>
              <span class="be-option-text"><span class="be-option-title">${esc(STRATEGY_LABEL[s])}${s === 'auto' ? ' (recommended)' : ''}</span></span>
            </label>`).join('')}
          <p class="ct-sub imp-help">${esc(STRATEGY_HELP[state.strategy])}</p>
        </fieldset>
        <label class="be-option imp-fallback"><input type="checkbox" class="form-check-input" data-act="custom-all" ${state.customAll ? 'checked' : ''}><span class="be-option-text"><span class="be-option-title">Import everything as custom music</span><span class="be-option-sub">Skip the MusicBrainz Catalog and save every file under Custom Music.</span></span></label>
        ${state.customAll ? customFolderFieldHtml() : ''}
        ${can ? '' : '<p class="ct-note">Importing a folder needs the MajesticTab app on a computer, or Chrome or Edge. Phones can add tabs to a song one at a time.</p>'}
        <div class="be-actions">
          <button type="button" class="btn btn-sm btn-theme-primary" data-act="choose" ${can ? '' : 'disabled'}>${files ? 'Choose files' : 'Choose folder'}</button>
          <span class="be-status" role="status">${esc(state.summary)}</span>
        </div>`;
    }

    function reviewHtml() {
        const c = counts();
        const importing = state.phase === 'importing';
        const shown = state.filter === 'attention' ? state.rows.filter((r) => ['attention', 'wait'].includes(verdict(r)) && !r.imported) : state.rows;
        return `
        <div class="imp-top">
          <div class="be-stats-row" role="status" data-part="head">${headHtml()}</div>
          ${importing ? `<div class="be-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round((state.importDone / Math.max(1, state.importTotal)) * 100)}"><div class="be-progress-fill" style="width:${Math.round((state.importDone / Math.max(1, state.importTotal)) * 100)}%"></div></div>` : ''}
          <div class="be-actions imp-actions">
            <button type="button" class="btn btn-sm btn-theme-primary" data-act="import" ${importing || !c.ready ? 'disabled' : ''}>${importing ? importingLabel() : (c.ready ? `Import ${plural(c.ready, 'tab', 'tabs')}` : 'Import')}</button>
            ${importing ? '<button type="button" class="ct-text" data-act="cancel-import">Cancel</button>' : ''}
            ${importing ? '' : `
            <label class="imp-strategy-pick">
              <span class="imp-sub">Pair by</span>
              <select class="form-select form-select-sm" data-act="strategy" aria-label="How the files are named">
                ${STRATEGIES.map((s) => `<option value="${s}" ${state.strategy === s ? 'selected' : ''}>${esc(STRATEGY_LABEL[s])}</option>`).join('')}
              </select>
            </label>
            ${c.attention || state.filter !== 'all' ? `<button type="button" class="ct-text" data-act="${state.filter === 'all' ? 'only-attention' : 'show-all'}">${state.filter === 'all' ? (c.attention === 1 ? 'Show the one that needs a look' : `Show the ${c.attention} that need a look`) : 'Show all'}</button>` : ''}
            <button type="button" class="ct-text" data-act="select-all">Select all</button>
            <button type="button" class="ct-text" data-act="select-none">Select none</button>
            <button type="button" class="ct-text" data-act="choose">Choose another folder</button>`}
          </div>
          ${importing ? '' : `<label class="be-option imp-fallback"><input type="checkbox" class="form-check-input" data-act="skip-existing" ${state.skipExisting ? 'checked' : ''}><span class="be-option-text"><span class="be-option-title">Skip files that add nothing new</span><span class="be-option-sub">A tab file is left out when its song, or its album’s tab book, already has a tab. A pack is left out when its song already has its score, stems, audio and sync data. Check its row to import it anyway. A file already imported is never offered again.</span></span></label>`}
          ${importing ? '' : `<label class="be-option imp-fallback"><input type="checkbox" class="form-check-input" data-act="custom-all" ${state.customAll ? 'checked' : ''}><span class="be-option-text"><span class="be-option-title">Import everything as custom music</span><span class="be-option-sub">Skip the MusicBrainz Catalog and save every file under Custom Music using the names from the file.</span></span></label>`}
          ${importing || state.customAll ? '' : `<label class="be-option imp-fallback"><input type="checkbox" class="form-check-input" data-act="custom-fallback" ${state.customFallback ? 'checked' : ''}><span class="be-option-text"><span class="be-option-title">Import files with no good match as custom music</span><span class="be-option-sub">The MusicBrainz Catalog is tried first. Songs it cannot find, or only guesses at, are saved under the names from the file.</span></span></label>`}
          ${importing || (!state.customAll && !state.customFallback) ? '' : customFolderFieldHtml()}
          ${state.summary ? `<div class="be-status" role="status">${esc(state.summary)}</div>` : ''}
        </div>
        ${state.rows.length === 0 ? '<p class="ct-empty">No Guitar Pro, PDF, text or Music Pack files were found in that folder.</p>' : ''}
        <div class="imp-list">${shown.map(rowHtml).join('')}</div>`;
    }

    function render() {
        if (!alive || !root.isConnected) return;
        if (state.phase === 'scanning') {
            root.innerHTML = `<div class="be-stats-row" role="status">Looking through the folder… ${plural(state.foundCount, 'file', 'files')} so far</div>
              <div class="be-actions"><button type="button" class="ct-text" data-act="cancel-scan">Cancel</button></div>`;
        } else if (state.phase === 'setup') root.innerHTML = setupHtml();
        else root.innerHTML = reviewHtml();
    }

    /** One row (and the header counts) changed: redraw only those, so a long list stays steady while lookups arrive. */
    function patch(id) {
        if (!alive || !root.isConnected) return;
        if (!id || state.phase === 'setup' || state.phase === 'scanning') { render(); return; }
        const el = root.querySelector(`[data-row="${id}"]`);
        const row = state.rows.find((r) => r.id === id);
        if (el && row) {
            const hadFocus = el.contains(document.activeElement);
            el.outerHTML = rowHtml(row);
            if (hadFocus && state.openId === id) root.querySelector(`[data-row="${id}"] [data-act="search-text"]`)?.focus();
        }
        const head = root.querySelector('[data-part="head"]');
        if (head) head.innerHTML = headHtml();
        const importBtn = root.querySelector('[data-act="import"]');
        if (importBtn && state.phase === 'review') {
            const n = counts().ready;
            importBtn.textContent = n ? `Import ${plural(n, 'tab', 'tabs')}` : 'Import';
            importBtn.disabled = !n;
        } else if (state.phase === 'importing') {
            const bar = root.querySelector('.be-progress-fill');
            if (bar) bar.style.width = `${Math.round((state.importDone / Math.max(1, state.importTotal)) * 100)}%`;
            const btn = root.querySelector('[data-act="import"]');
            if (btn) btn.textContent = importingLabel();
        }
    }

    const onChange = (id) => patch(id);
    listeners.add(onChange);

    async function choose() {
        const controller = new AbortController();
        state.scanController = controller;
        state.foundCount = 0;
        const previous = state.phase;
        try {
            state.phase = 'scanning';
            render();
            const result = await pickAndScanFolder((n) => {
                state.foundCount = n;
                if (n % 25 === 0) render();
            }, controller.signal);
            if (!alive && !result) return;
            if (!result || controller.signal.aborted) { state.phase = previous === 'scanning' ? 'setup' : previous; state.scanController = null; notify(); return; }
            state.scanController = null;
            loadScanResult(result);
        } catch (err) {
            console.error('[Bulk import] Could not read the folder:', err);
            state.phase = previous === 'scanning' ? 'setup' : previous;
            state.scanController = null;
            showToast('Could not read that folder', 'error');
            notify();
        }
    }

    async function runSearch(rowId) {
        const row = state.rows.find((r) => r.id === rowId);
        const input = root.querySelector(`[data-for="${rowId}"] [data-act="search-text"]`);
        if (!row || !input) return;
        const text = input.value.trim();
        const seq = ++searchSeq;
        searches.set(rowId, { text, results: null, busy: Boolean(text), error: '' });
        patch(rowId);
        if (!text) return;
        try {
            const results = row.kind === 'album' ? await searchAlbums(text) : await searchSongs(text);
            if (seq !== searchSeq) return;
            searches.set(rowId, { text, results, busy: false, error: '' });
        } catch (err) {
            if (seq !== searchSeq) return;
            searches.set(rowId, { text, results: [], busy: false, error: `Search failed: ${err?.message || 'no answer from the MusicBrainz Catalog'}` });
        }
        patch(rowId);
    }

    root.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn || !root.contains(btn)) return;
        const act = btn.dataset.act;
        const rowEl = btn.closest('[data-row]');
        const searchEl = btn.closest('[data-for]');
        const rowId = rowEl?.dataset.row || searchEl?.dataset.for;
        const row = state.rows.find((r) => r.id === rowId);
        if (act === 'choose') choose();
        else if (act === 'cancel-scan') { state.scanController?.abort(); }
        else if (act === 'import') startImport();
        else if (act === 'cancel-import') cancelImport();
        else if (act === 'select-all' || act === 'select-none') {
            // Every row in view that has a song or album to go to; “Check this” rows count as looked at. Rows left out for
            // already having a tab stay out while that switch is on (check a row by hand to import it anyway).
            const on = act === 'select-all';
            const inView = state.filter === 'attention' ? state.rows.filter((r) => ['attention', 'wait'].includes(verdict(r)) && !r.imported) : state.rows;
            for (const r of inView) {
                if (!r.pick || r.imported) continue;
                r.excluded = !on;
                if (on) r.confirmed = true;
            }
            render();
        }
        else if (act === 'only-attention') { state.filter = 'attention'; render(); }
        else if (act === 'show-all') { state.filter = 'all'; render(); }
        else if (act === 'change' && row) {
            const prev = state.openId;
            state.openId = state.openId === row.id ? null : row.id;
            if (prev && prev !== row.id) patch(prev);
            patch(row.id);
            root.querySelector(`[data-row="${row.id}"] [data-act="search-text"]`)?.focus();
        } else if (act === 'retry' && row) {
            Object.assign(row, { stage: 'queued', error: '' });
            patch(row.id);
            resolveWithRetry(row, null).then(() => { markSiblings(); notify(); });
        } else if (act === 'close-search' && row) { state.openId = null; patch(row.id); root.querySelector(`[data-row="${row.id}"] [data-act="change"]`)?.focus(); }
        else if (act === 'search-go' && row) runSearch(row.id);
        else if (act === 'kind' && row) { searches.delete(row.id); setKind(row, btn.dataset.kind); patch(row.id); }
        else if (act === 'use-custom' && row) {
            const field = (n) => searchEl?.querySelector(`[data-field="${n}"]`)?.value.trim() || '';
            const title = field('title');
            if (!title) { searchEl?.querySelector('[data-field="title"]')?.focus(); return; }
            row.pick = customPick({ title, artist: field('artist'), album: field('album') }, row.kind);
            row.status = 'custom';
            row.manual = true;
            row.excluded = false;
            row.forced = false;
            markHad(row);
            row.stage = 'done';
            row.dupSeen = true; // a song the person chose is theirs: never left out as a sibling
            markSiblings();
            state.openId = null;
            render();
            root.querySelector(`[data-row="${row.id}"] [data-act="change"]`)?.focus();
        }
        else if (act === 'pick' && row) {
            const s = searches.get(row.id);
            const list = s?.results || row.candidates;
            const chosen = list?.[Number(btn.dataset.i)];
            if (!chosen) return;
            row.pick = chosen;
            row.manual = true;
            row.status = chosen.source === 'library' ? 'library' : 'match';
            row.excluded = false;
            row.forced = false;
            markHad(row);
            row.stage = 'done';
            row.dupSeen = true; // a song the person chose is theirs: never left out as a sibling
            markSiblings();
            state.openId = null;
            render();
            root.querySelector(`[data-row="${row.id}"] [data-act="change"]`)?.focus();
        }
    });
    root.addEventListener('change', (e) => {
        const t = e.target;
        if (t.name === 'impStrategy') { state.strategy = t.value; render(); return; }
        if (t.dataset.act === 'strategy') { state.strategy = t.value; if (state.rows.length) { restartLookups(); render(); } return; }
        if (t.dataset.act === 'skip-existing') { state.skipExisting = t.checked; render(); return; }
        if (t.dataset.act === 'custom-all') { state.customAll = t.checked; applyCustomAll(); render(); return; }
        if (t.dataset.act === 'custom-fallback') { state.customFallback = t.checked; applyCustomFallback(); render(); return; }
        if (t.dataset.act === 'custom-folder') { state.customFolder = t.value; applyCustomFolder(); return; }
        if (t.dataset.act === 'include') {
            const row = state.rows.find((r) => r.id === t.closest('[data-row]')?.dataset.row);
            if (row) {
                row.excluded = !t.checked;
                if (t.checked) { row.confirmed = true; row.forced = true; }
                markSiblings();
                render();
            }
        }
    });
    root.addEventListener('input', (e) => {
        if (e.target.dataset?.act === 'custom-folder') {
            state.customFolder = e.target.value;
            applyCustomFolder();
        }
    });
    root.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.dataset?.act === 'search-text') {
            e.preventDefault();
            runSearch(e.target.closest('[data-for]')?.dataset.for);
        } else if (e.key === 'Escape' && state.openId && e.target.closest?.('[data-for]')) {
            e.stopPropagation();
            const id = state.openId;
            state.openId = null;
            patch(id);
            root.querySelector(`[data-row="${id}"] [data-act="change"]`)?.focus();
        }
    });

    render();
    // Lookups started before the page was left carry on; the page shows where they are
    return () => {
        alive = false;
        listeners.delete(onChange);
    };
}

// --- The two modes ---------------------------------------------------------------------------------------------------

let mode = 'tabs'; // 'tabs' | 'audio'; kept while Tools is left, like each mode's own review

export function renderBulkImportTool(container) {
    const host = document.createElement('div');
    host.className = 'imp-modes';
    container.appendChild(host);
    const bar = document.createElement('div');
    bar.className = 'imp-kind imp-mode-bar';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'What to import');
    const body = document.createElement('div');
    host.append(bar, body);
    let dispose = null;
    const show = () => {
        dispose?.();
        body.replaceChildren();
        bar.innerHTML = ['tabs', 'audio'].map((m) => `<button type="button" class="ct-text imp-kind-btn" data-mode="${m}" aria-pressed="${mode === m}">${m === 'tabs' ? 'Tabs' : 'Audio files'}</button>`).join('');
        dispose = mode === 'audio' ? renderAudioImport(body) : renderTabsImport(body);
    };
    bar.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-mode]');
        if (!btn || btn.dataset.mode === mode) return;
        mode = btn.dataset.mode;
        show();
        bar.querySelector(`[data-mode="${mode}"]`)?.focus();
    });
    show();
    return () => dispose?.();
}
