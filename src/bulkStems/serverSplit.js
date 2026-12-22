// serverSplit.js
// Splitting with a server container (build/tauri/server/src/split.rs). The server only processes: this names each song's
// recording to it, and adds the finished sets to the library with the app's own writer (stemSplit.js, saveStems), so one
// thing writes a song folder's stems. Whichever browser is here when a set is ready adds it; the server lets one claim it.
// The desktop app's Remote access does not use this: the computer splits and saves by itself.

import { isWebRemote } from '../libraryHere.js';

const EVERY_MS = 5000;
const remote = () => window.__MT_REMOTE__;
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const newId = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const underLibrary = (path) => `/library/${path}`;

/**
 * What the server needs to know of each song to split: where its recording is, or the audio itself when it is inside a tab
 * or a pack, which the server cannot open.
 */
export async function serverJobs(songs) {
    const { getFolderLibrary, resolveByPath } = await import('../folderLibraryPath.js');
    const { pathAudioId, pathPlayerKey, pathAudioFile } = await import('../folderLibraryPlayer.js');
    const jobs = [];
    for (const song of songs) {
        const tabId = song.embeddedTab || song.defaultTabId || null;
        const extra = { tabId, artist: song.artist, title: song.title, embedded: !song.mix };
        const job = { id: song.id, extra };
        const send = async (bytes) => {
            job.upload = newId();
            await remote().splits.upload(job.upload, bytes);
        };
        if (song.mix) {
            const file = song.mix.sources.find((s) => s.type === 'file' && s.path);
            const path = underLibrary(`${song.id}/${file.path}`);
            job.name = file.path.slice(file.path.lastIndexOf('/') + 1);
            job.mixAudioId = pathAudioId(song.id, song.mix.id);
            if (await remote().fs.exists(path)) {
                job.path = job.origin = path;
            } else {
                // Only inside a pack
                const pack = song.mix.origins?.find((o) => o.kind === 'pack');
                pathPlayerKey({ librarySongId: song.id, tabId, artist: song.artist, title: song.title });
                const audio = await pathAudioFile(job.mixAudioId);
                if (!pack || !audio?.data) throw new Error(`The recording of ${song.title} could not be read`);
                job.origin = underLibrary(`${song.id}/${pack.pack}`);
                await send(new Uint8Array(audio.data.arrayBuffer ? await audio.data.arrayBuffer() : audio.data));
            }
        } else {
            const { embeddedRecording } = await import('./bulkStemsTool.js');
            const songKey = pathPlayerKey({ librarySongId: song.id, tabId, artist: song.artist, title: song.title });
            const mix = await embeddedRecording(song, songKey);
            const ref = resolveByPath(song.id, song.embeddedTab, getFolderLibrary())?.scoreBytesRef;
            job.name = mix.name;
            job.mixAudioId = mix.id;
            job.origin = underLibrary(ref.path);
            extra.points = mix.points;
            await send(new Uint8Array(await mix.data.arrayBuffer()));
        }
        jobs.push(job);
    }
    return jobs;
}

/** Adds one finished set to the library. False when its song is not in this browser's library (yet). */
export async function addResult(result, { splits }, deps) {
    const { getSong, songKeyOf, saveStems, finishSplit } = deps;
    const view = getSong(result.id);
    if (!view) return false;
    // Added already, by a browser that did not get to say so, or given stems some other way meanwhile
    const hasStems = (view.recordings || []).some((r) => r.stemGroup || r.stems?.length || r.role === 'stem');
    if (!hasStems) {
        const songKey = songKeyOf(result);
        if (!songKey) return false;
        const mix = { id: result.mixAudioId, name: result.name, embedded: result.extra.embedded, points: result.extra.points };
        const stems = result.parts.map((p) => ({ name: p.source, levelDb: p.levelDb }));
        const done = await saveStems(songKey, mix, {
            stems, frames: result.frames, device: 'server',
            encodedPart: (part) => splits.part(result.job, part.source, result.parts.find((p) => p.source === part.source).bytes),
        });
        await finishSplit(songKey, mix, done);
    }
    return true;
}

async function dependencies() {
    const [{ getFolderLibrary }, { pathPlayerKey }, { saveStems }, { finishSplit }] = await Promise.all([
        import('../folderLibraryPath.js'), import('../folderLibraryPlayer.js'), import('../audioSync/stemSplit.js'), import('./bulkStemsTool.js'),
    ]);
    const lib = getFolderLibrary();
    return {
        getSong: (id) => lib?.getSong(id),
        songKeyOf: (r) => pathPlayerKey({ librarySongId: r.id, tabId: r.extra.tabId, artist: r.extra.artist, title: r.extra.title }),
        saveStems, finishSplit,
    };
}

/** Looks for finished sets while the page is in view, against a server container that allows changes. */
export async function initServerSplit() {
    if (!isWebRemote() || (await remote().can().catch(() => null))?.split !== 'server') return;
    const claimant = newId();
    const failed = new Set();   // not tried again by this page: another one, or this one reloaded, may manage
    let busy = false;
    const look = async () => {
        if (busy || document.visibilityState !== 'visible') return;
        busy = true;
        let added = 0;
        try {
            if (!await remote().allowsChanges()) return;
            const results = (await remote().splits.results()).filter((r) => !failed.has(r.job));
            if (!results.length) return;
            const deps = await dependencies();
            for (const result of results) {
                if (!await remote().splits.claim(result.job, claimant)) continue;
                try {
                    if (!await addResult(result, remote(), deps)) continue;
                    await remote().splits.done(result.job, claimant);
                    added++;
                } catch (err) {
                    failed.add(result.job);
                    console.warn(`[Separation] the stems of ${result.name} were not added:`, err);
                }
            }
        } catch (err) {
            console.warn('[Separation] could not look for finished stems:', err);
        } finally {
            busy = false;
            if (added) window.dispatchEvent(new CustomEvent('libraryDataChanged'));
        }
    };
    setInterval(look, EVERY_MS);
    look();
}
