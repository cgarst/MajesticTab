// songLoadHold.js
// Keeps a slow read of a song (from a cloud folder: the file is downloaded first) going when the phone app is left or the screen is locked.
// The read runs under the platform's background task (backgroundTask.js, kind 'song'). A read that is done quickly starts none, so a song
// that is on the device shows nothing. A song is several reads (the score, then each recording or stem), so the task is kept over the gap
// between them: Android does not let a new one start once the app is in the background.
import { startBackgroundTask } from './backgroundTask.js';

export const SONG_LOAD_DELAY_MS = 500;
export const SONG_LOAD_LINGER_MS = 2000;

let pending = 0;
let task = null;
let startTimer = null;
let endTimer = null;

/** Runs `read` (async) and returns what it gives; `title` is the song's name for the system's progress display. */
export async function holdForSongLoad(title, read) {
    pending++;
    clearTimeout(endTimer);
    if (!task && !startTimer) {
        startTimer = setTimeout(() => {
            startTimer = null;
            if (globalThis.document?.visibilityState === 'hidden') return;   // too late to ask for one
            task = startBackgroundTask({ kind: 'song', title: 'Loading song', detail: title || '' });
        }, SONG_LOAD_DELAY_MS);
    }
    try {
        return await read();
    } finally {
        if (!--pending) {
            clearTimeout(startTimer);
            startTimer = null;
            if (task) endTimer = setTimeout(() => { task?.end('done'); task = null; }, SONG_LOAD_LINGER_MS);
        }
    }
}
