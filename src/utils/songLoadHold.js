// songLoadHold.js
// Keeps a slow read of a song (from a cloud folder: the file is downloaded first) going when the phone app is left or the screen is locked.
// The read runs under the platform's background task (backgroundTask.js, kind 'song'). A read that is done quickly starts none, so a song
// that is on the device shows nothing. After a slow one, Android is asked (once per device) to allow the notification, so the
// question never holds up opening the song. A song is several reads (the score, then each recording or stem), so the task is kept over the gap
// between them: Android does not let a new one start once the app is in the background.
// iOS may suspend the page in the background, so there the download is not left to these reads: fetchSongFiles has the app ask for all of the
// song's files at once, and the native side waits for them under its own task (song_fetch_ios.rs), or, from a library server,
// downloads them itself (server_fetch_commands.rs; on Android too, under the task held here until the last file is in).
import { startBackgroundTask, askToShowBackgroundTasks } from './backgroundTask.js';
import { isIOSDevice } from './iosAudioUnlock.js';

export const SONG_LOAD_DELAY_MS = 500;
export const SONG_LOAD_LINGER_MS = 2000;

let pending = 0;
let task = null;
let startTimer = null;
let endTimer = null;
let shown = null;   // what a download last said of itself, for a task that starts after it

// Android's notification; iOS's task is the app's own (server_fetch_commands.rs)
function showPercent(title, percent) {
    if (shown?.percent === percent && shown.detail === title) return;   // Android limits how often a notification may change
    shown = { title: 'Loading song', detail: title || '', percent, indeterminate: false };
    task?.update(shown);
}

/** A phone's library on a server, or on iOS in a folder the person chose (iCloud Drive or a provider's): fetches every file of the song at `path`. Never waits or throws. */
export function fetchSongFiles(lib, path, title) {
    const place = lib?.place?.();
    if (place?.fetchSong) {   // a library server (libraryServer.js)
        const progress = (loaded, total) => showPercent(title, Math.floor((loaded / total) * 100));
        holdForSongLoad(title, () => place.fetchSong(path, title, progress)).catch((err) => console.warn('Could not fetch the song\'s files:', err));
        return;
    }
    const invoke = globalThis.window?.__TAURI__?.core?.invoke;
    if (!invoke || !isIOSDevice() || place?.kind !== 'folder' || !place.chosen) return;
    Promise.resolve(invoke('song_fetch', { folder: `${place.root.replace(/\/+$/, '')}/${path}`, title: title || '' })).catch((err) => console.warn('Could not fetch the song\'s files:', err));
}

/** Runs `read` (async) and returns what it gives; `title` is the song's name for the system's progress display. */
export async function holdForSongLoad(title, read) {
    pending++;
    clearTimeout(endTimer);
    if (!task && !startTimer) {
        startTimer = setTimeout(() => {
            startTimer = null;
            if (globalThis.document?.visibilityState === 'hidden') return;   // too late to ask for one
            task = startBackgroundTask({ kind: 'song', title: 'Loading song', detail: title || '' });
            if (shown) task.update(shown);
        }, SONG_LOAD_DELAY_MS);
    }
    try {
        return await read();
    } finally {
        if (!--pending) {
            clearTimeout(startTimer);
            startTimer = null;
            if (task) endTimer = setTimeout(() => { task?.end('done'); task = null; shown = null; askToShowBackgroundTasks(); }, SONG_LOAD_LINGER_MS);
            else shown = null;
        }
    }
}
