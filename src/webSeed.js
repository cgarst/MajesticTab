// webSeed.js
// What a browser on Remote access starts from: what the desktop app keeps itself and not in the library folder. Both sides are here. The app answers
// web_host.rs's `seed` requests (the library index, its recents, and its settings, per-song ones and resume positions among them); the browser takes
// the index once, when it has none, and the recents at every load. Settings are applied before the app starts, by webRemote.js. Nothing goes back.

/** Settings that describe this computer, or point at what a browser does not have. */
const COMPUTER_ONLY = /^(majestictab_(web_host|library_device_id|library_folder|library_places|library_server|phone_library_folder|android_library_files|update_channel|split_|last_backup_at|notif_prompted|pending_browser_target)|debugMode$|mt_web)|token|secret/i;

export const RECENTS_LIMIT = 15;
export const RECENTS_SEEN_KV = 'recentsFromComputer';

/** The settings of `storage` a browser may have: { key: value }. */
export function settingsToSend(storage) {
    const out = {};
    for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key && !COMPUTER_ONLY.test(key)) out[key] = storage.getItem(key);
    }
    return out;
}

/** The app's answer to one request. `lib` is the folder library. */
export async function seedAnswer(part, { lib, storage = globalThis.localStorage }) {
    if (part === 'settings') return { storage: settingsToSend(storage) };
    const kept = await lib?.exportCache?.({ index: part === 'library' });
    return kept || {};
}

/** Answers browsers while Remote access is on. */
export async function serveSeeds(tauri = globalThis.window?.__TAURI__) {
    await tauri?.event?.listen('web-host-seed', async ({ payload }) => {
        let answer = {};
        try {
            const { getFolderLibrary } = await import('./folderLibraryPath.js');
            answer = await seedAnswer(payload.part, { lib: getFolderLibrary() });
        } catch (err) { console.warn('[Remote access] could not hand a browser its starting data:', err); }
        await tauri.core.invoke('web_host_seed_put', { id: payload.id, body: JSON.stringify(answer) });
    });
}

/**
 * The computer's recents joined to the browser's: only what the computer opened since the last time is added, so what was removed here stays removed.
 * Newest first, one entry per path.
 */
export function mergeRecents(mine, theirs, seen = 0) {
    const byPath = new Map((mine || []).map((e) => [e.path, e]));
    let newest = seen;
    for (const e of theirs || []) {
        if (!(e?.openedAt > seen)) continue;
        newest = Math.max(newest, e.openedAt);
        const have = byPath.get(e.path);
        if (!have || e.openedAt > have.openedAt) byPath.set(e.path, e);
    }
    return { list: [...byPath.values()].sort((a, b) => b.openedAt - a.openedAt).slice(0, RECENTS_LIMIT), seen: newest };
}

/** The browser's side, run when its library cache opens. Returns the reconcile state to start from. A computer that does not answer changes nothing. */
export async function seedBrowserCache(remote, cache, state) {
    let next = state;
    try {
        if (!state) {
            const kept = await remote.seed('library');
            if (kept.state) {
                await cache.save(kept.state, { put: kept.inputs || [], drop: [] });
                next = await cache.load();
            }
        }
        const { recents } = await remote.seed('recents');
        if (recents?.length) {
            const merged = mergeRecents(await cache.getKv('recents'), recents, (await cache.getKv(RECENTS_SEEN_KV)) || 0);
            await cache.putKv('recents', merged.list);
            await cache.putKv(RECENTS_SEEN_KV, merged.seen);
        }
    } catch (err) { console.warn('[library] the computer sent no starting data:', err); }
    return next;
}
