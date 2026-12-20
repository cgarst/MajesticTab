// audioSync/needsAudio.js
// A video a song's sync points were made on, that the song has no audio for yet. The map is kept with the video's id
// (syncStore media `{ kind: 'youtube', videoId }`, the key `yt_<id>`); once the app does not play videos, it is only the
// name of the recording the map belongs to. Getting the matching audio (Edit sounds: from a service, or a file the
// person chooses) copies the map onto that audio (serviceAudio.copyVideoMap) and the video is no longer listed here.
// Unit tested in tests/audioSync/needsAudio.test.mjs.

import { listOwnRecords } from './syncStore.js';

const SLACK_MS = 1500;      // an audio file this much shorter than the last point still fits (fades, trimmed silence)
const DIFFERENT_MS = 3000;  // a length this far from the one the map was made on is a different cut

/**
 * The videos of a song that have map points and no audio carrying them.
 * @returns {{videoId: string, label: string, pointCount: number, lastPointMs: number}[]} newest map first
 */
export function videosNeedingAudio(songKey, storage) {
    const records = listOwnRecords(songKey, storage);
    const copied = new Set(records.map((r) => r.media.origin?.fromVideoId).filter(Boolean));
    return records
        .filter((r) => r.media.kind === 'youtube' && r.points.length && !copied.has(r.media.videoId))
        .map((r) => ({
            videoId: r.media.videoId,
            label: r.media.label || '',
            pointCount: r.points.length,
            lastPointMs: r.points[r.points.length - 1].timeMs
        }));
}

/** The address that opens a video in the browser. */
export const videoLink = (videoId) => `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;

const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

/**
 * Whether an audio file can carry a map made on another recording. Never blocks: a slightly different cut still maps
 * well and the editor can nudge it, so this only says what to tell the person.
 * @param {number|null} audioMs the file's length
 * @param {{lastPointMs: number, durationMs?: number|null}} map the map's last point, and the recording's length when the pack gave it
 * @returns {{fits: boolean, warning: string|null}}
 */
export function checkAudioFit(audioMs, { lastPointMs, durationMs = null }) {
    if (!Number.isFinite(audioMs) || audioMs <= 0) return { fits: true, warning: null };
    if (audioMs + SLACK_MS < lastPointMs) {
        return { fits: false, warning: `This audio is ${clock(audioMs)} long, but the mapping reaches ${clock(lastPointMs)}.` };
    }
    if (Number.isFinite(durationMs) && durationMs > 0 && Math.abs(audioMs - durationMs) > DIFFERENT_MS) {
        return { fits: false, warning: `This audio is ${clock(audioMs)} long. The mapping was made on a ${clock(durationMs)} version.` };
    }
    return { fits: true, warning: null };
}
