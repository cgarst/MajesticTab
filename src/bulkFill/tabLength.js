// tabLength.js
// How long a library song's Guitar Pro tabs play, repeats included. Bulk audio uses it to tell apart several matches
// with the same title and artist (fetchForSong.js). Only tabs already on this device are read.

import { getFolderLibrary, scoreBytesOnDevice } from '../folderLibraryPath.js';
import { extractPlayedBarsFromFile } from '../urlImport/attachSync.js';

const GP_FORMAT = /^gp[345x]?$/i;

/** Seconds of the played bars, or null when any bar's length is unknown. */
export function playedSeconds(bars) {
    if (!bars?.length || bars.some((b) => !(b.seconds > 0))) return null;
    return bars.reduce((sum, b) => sum + b.seconds, 0);
}

/** The playing time of each of the song's tabs that can be read, in seconds; empty when there is none. */
export async function tabSeconds(song, lib = getFolderLibrary()) {
    const out = [];
    try {
        const view = lib?.getSong?.(song.id);
        for (const score of view?.scores || []) {
            if (!score.sha256 || !GP_FORMAT.test(score.format || '')) continue;
            const bytes = await scoreBytesOnDevice(view.path, score.sha256, lib);
            const seconds = bytes && playedSeconds(await extractPlayedBarsFromFile(bytes));
            if (seconds) out.push(seconds);
        }
    } catch (error) {
        console.warn('Could not read how long the tab plays:', error);
    }
    return out;
}
