// folderLibraryUsage.js
// What the folder library store holds, for the storage diagram in Settings and the backup card (flag on only). Pure: it takes a store listing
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
