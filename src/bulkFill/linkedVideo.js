// linkedVideo.js
// The YouTube video a library song already has for its full band recording. Bulk audio asks for that video's audio before
// it searches by artist and title, and the file it gets takes the video's sync points: it is the same recording.
// Unit tested in tests/fillRun.test.mjs.

const videoOf = (rec) => rec?.sources?.find((s) => s.type === 'youtube' && s.videoId)?.videoId || null;

/** The video id of the song's full band recording (the chosen one first), or null. `view` is the library's song view. */
export function linkedVideoId(view) {
    const recs = (view?.recordings || []).filter((r) => !r.alternateSyncOf);
    const chosen = recs.find((r) => r.id === view?.selected?.original);
    return videoOf(chosen) || videoOf(recs.find((r) => (!r.role || r.role === 'original') && videoOf(r)));
}

export const watchAddress = (videoId) => `https://www.youtube.com/watch?v=${videoId}`;

/**
 * After a file was added and chosen as the song's full band recording: when `sourceUrl` names one of the song's videos,
 * copies that video's sync points to the file. Points the file already has, and stale ones, are left alone.
 */
export async function copyLinkedVideoMap(lib, path, sourceUrl) {
    let address = String(sourceUrl || '');
    try { address = decodeURIComponent(address); } catch { /* read it as it is */ }
    await lib?.loadSyncs?.(path);
    const view = lib?.getSong(path);
    const file = view?.recordings?.find((r) => r.id === view.selected?.original);
    const video = view?.recordings?.find((r) => !r.alternateSyncOf && videoOf(r) && address.includes(videoOf(r)));
    if (!file || !video || video.id === file.id) return;
    for (const sync of video.syncs || []) {
        if (sync.stale || !sync.data?.points || file.syncs?.some((s) => s.score === sync.score)) continue;
        await lib.writeMapping(path, { scoreSha: sync.score, recordingId: file.id, anchorType: sync.anchorType, points: sync.data.points });
    }
}
