// audioSync/serviceAudio.js
// A song's audio from one of the person's own API providers (urlImport/providerApi.js): search words or a video link give
// matches to choose from, or the audio file. Edit sounds (soundEdit.js) shows it and adds the file.

import { getSources, servesAudio } from '../webSearch.js';
import { askProvider } from '../urlImport/providerApi.js';
import { probeAddress } from '../urlImport/openFromUrl.js';
import { loadRecord, SYNC_CHANGED_EVENT } from './syncStore.js';
import { borrowRecord } from './borrowSync.js';

const AUDIO_TYPES = { m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav', webm: 'audio/webm' };

/** Every provider that gets audio: the one picked for audio searches first, then the user's order. */
export async function findAudioServices(sources = getSources()) {
    return [...sources].sort((a, b) => (Number(b.audioDefaultAt) || 0) - (Number(a.audioDefaultAt) || 0)).filter(servesAudio);
}

/** The first of those, or null. */
export async function findAudioService(sources = getSources()) {
    return (await findAudioServices(sources))[0] || null;
}

/** The file with an audio type: a service may send it as plain bytes, and the player goes by the type. */
export function asAudio(file) {
    if (/^audio\//i.test(file.type)) return file;
    const type = AUDIO_TYPES[/\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase()];
    return type ? new File([file], file.name, { type }) : file;
}

/**
 * Gets audio: from a provider, or from a direct link when none is given.
 * @param {string} input search words, a video link or a match's address; without a provider, the file's address
 * @param {{source?: object, signal?: AbortSignal, onProgress?: (update: {fraction: number|null, label: string, state: string}) => void}} [options]
 * @returns {Promise<{file: File}|{matches: {label: string, detail: string, value: string, address: string}[]}>}
 * @throws {Error} 'Cancelled.' when aborted, else why there is no audio
 */
export async function requestAudio(input, { source, signal, onProgress } = {}) {
    const found = source
        ? await askProvider(source, input, { audio: true, signal, onProgress })
        : await probeAddress(input, { strict: true, audio: true });
    if (signal?.aborted) throw new Error('Cancelled.');
    if (found?.choose) return { matches: found.choose.options };
    if (!found?.file) throw new Error('The service did not answer with audio.');
    return { file: asAudio(found.file) };
}

/**
 * Gives a recording the map of the song's video, as it is: the same recording starts at the same moment in both.
 * Returns false when the video has no map points, or the recording has its own already.
 */
export function copyVideoMap(songKey, videoId, media) {
    if (!videoId) return false;
    const from = loadRecord(songKey, { kind: 'youtube', videoId });
    if (!from?.points?.length) return false;
    const origin = { fromVideoId: videoId, fromSongKey: songKey, copiedAt: Date.now() };
    const saved = borrowRecord(songKey, from, { ...media, origin }, 0);
    if (saved) window.dispatchEvent(new CustomEvent(SYNC_CHANGED_EVENT));
    return Boolean(saved);
}
