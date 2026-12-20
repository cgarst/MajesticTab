// audioSync/serviceAudio.js
// A song's audio from one of the person's own search providers. A service says in its own description that it has an
// address for audio (urlImport/sourceKind.js); that address takes search text or a video link and answers with matches
// to choose from, or with a job whose file is the audio. Edit sounds (soundEdit.js) shows it and adds the file.
// Looking for a service never starts a job.

import { getSources, servesAudio } from '../webSearch.js';
import { findAudioAddress } from '../urlImport/sourceKind.js';
import { probeAddress } from '../urlImport/openFromUrl.js';
import { audioApiAddress } from '../urlImport/audioApi.js';
import { followJob } from '../urlImport/jobImport.js';
import { loadRecord, SYNC_CHANGED_EVENT } from './syncStore.js';
import { borrowRecord } from './borrowSync.js';

const AUDIO_TYPES = { m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav', webm: 'audio/webm' };

/**
 * Every provider whose service has audio, in the user's order. The built-ins are web pages and are not asked.
 * @returns {Promise<Array<{id: string, name: string, addressFor: (query: string) => string}>>} `addressFor` takes
 *   search text or a video link, and carries the access token of the provider's own entry
 */
export async function findAudioServices(sources = getSources()) {
    const found = [];
    // The provider picked for audio searches is asked first
    const picked = [...sources].sort((a, b) => (Number(b.audioDefaultAt) || 0) - (Number(a.audioDefaultAt) || 0));
    for (const source of picked) {
        let template = String(source.urlTemplate || '').trim();
        if (!servesAudio(source) || !template) continue;
        if (!/^https?:\/\//i.test(template)) template = `https://${template}`;
        const audio = await findAudioAddress(template);
        if (!audio) continue;
        if (audio.audioApi) {
            found.push({ id: source.id, name: source.name, audioApi: true, addressFor: (query) => audioApiAddress(audio.audioApi, query) });
            continue;
        }
        let token = '';
        try { token = (audio.tokenName && new URL(template.replace(/%s/g, 'x')).searchParams.get(audio.tokenName)) || ''; } catch { /* no token */ }
        found.push({
            id: source.id,
            name: source.name,
            addressFor(query, { first = false } = {}) {
                let url = audio.template.replace(/%s/g, () => encodeURIComponent(query));
                if (first && audio.first && !/(?:^|[?&])first=/.test(url)) url += `${url.includes('?') ? '&' : '?'}first=${encodeURIComponent(audio.first)}`;
                return token ? `${url}&${encodeURIComponent(audio.tokenName)}=${encodeURIComponent(token)}` : url;
            }
        });
    }
    return found;
}

/**
 * The first of the person's providers whose service has audio: the default one first, then the others. The built-ins
 * are web pages and are not asked.
 * @returns {Promise<{id: string, name: string, addressFor: (query: string) => string}|null>}
 */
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
 * Asks the service's audio address and follows the job it starts.
 * @param {string} address from addressFor, or a match's own
 * @param {{signal?: AbortSignal, onProgress?: (update: {fraction: number|null, label: string, state: string}) => void}} [options]
 * @returns {Promise<{file: File}|{matches: {label: string, detail: string, value: string, address: string}[]}>}
 * @throws {Error} 'Cancelled.' when aborted, else why there is no audio
 */
export async function requestAudio(address, { signal, onProgress } = {}) {
    const stopIfCancelled = () => { if (signal?.aborted) throw new Error('Cancelled.'); };
    const found = await probeAddress(address, { strict: true, audio: true, signal, onProgress });
    stopIfCancelled();
    if (found?.choose) {
        const { options, addressFor } = found.choose;
        return { matches: options.map((o) => ({ label: o.label, detail: o.detail, value: o.value, address: addressFor(o.value) })) };
    }
    const file = found?.job ? await followJob(found.job, { onProgress, signal }) : found?.file;
    stopIfCancelled();
    if (!file) throw new Error('The service did not answer with audio.');
    return { file: asAudio(file) };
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
