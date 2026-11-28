// conversionDownloadUi.js
// The cloud hand-over, step 1 (storage/conversionMarker.js, decided 2026-11-28): one device converts, the others download. A device whose sync
// location holds the marker another device left after converting is offered that library at its startup prompt (conversionPrompt.js) instead of
// converting its own. Download runs a confirmed tree sync into the empty new library (runDownload in storage/libraryConversion.js), with progress
// and Cancel; a stopped download continues from what is there. The old library is not touched and stays removable later. Undo (decided 2026-11-28:
// local only) removes the downloaded files from this device by the conversion undo's rules, after forgetting the location's sync baseline, so the
// cloud is never changed and a later sync downloads the library again.
// Changes made on this device after the other device converted are not carried over yet (step 2); the screen says so.
// The building blocks (show, list, progress, guard...) come from conversionUi.js as `H`, so both screens look and behave the same.

const convertedWhere = (H, mk) => `on ${mk?.device || 'another device'}${mk?.at ? ` on ${H.day(mk.at)}` : ''}`;
const notCarried = 'Songs changed on this device since then are not in the download. They stay in your current library.';

/** The sync location to download from: the one the prompt found, or (Settings, a later start) this device's location opened again. */
async function downloadPlace(S) {
    if (S.prompt?.download?.remote) return S.prompt.download;
    try { return await (await import('./conversionPrompt.js')).openSyncLocation(); } catch { return null; }
}

export function viewDownload(S, H, d) {
    H.show(S,
        H.lead(`Your library was converted ${convertedWhere(H, d.marker)}. Download it to this device.`),
        H.list([...(Number.isFinite(d.marker?.songs) ? [['Songs and books', String(d.marker.songs)]] : []), ['Takes', 'A while for a large library']]),
        H.notes(['Your current library is not changed or removed. You can remove it later in Settings to free the space.', notCarried]),
        H.actions(H.button('Download', () => startDownload(S, H, d), { primary: true, id: 'convDownloadBtn' }),
            S.prompt ? H.button('Not now', () => S.prompt.later(), { id: 'convLaterBtn' }) : null));
}

async function startDownload(S, H, d) {
    const place = await downloadPlace(S);
    if (!place?.remote) {
        H.show(S, H.say0('error', 'Your sync location can\'t be reached now. Nothing was downloaded. Try again when you\'re online.'),
            H.actions(S.prompt ? H.button('Not now', () => S.prompt.later(), { primary: true }) : H.button('Close', S.close, { primary: true })));
        return;
    }
    const t0 = Date.now();
    const label = 'Downloading your library…';
    const res = await H.guard(S, async () => {
        H.progress(S, { label, value: 0, onCancel: () => {} });
        return S.core.runDownload({
            kv: S.ctx.kv, store: S.ctx.store, marker: d?.marker || null, location: place.location,
            syncTree: ({ shouldStop, onProgress }) => S.lib.syncTree(place.remote, { location: place.location, auto: false, confirmed: true, shouldStop, onProgress }),
            shouldStop: () => S.stop,
            onProgress: (p) => { if (p.total > 0) H.progress(S, { label, detail: `${p.current} of ${p.total}${p.name ? ` · ${p.name.split('/').pop()}` : ''}`, value: (p.current / p.total) * 100 }); },
            isSyncRunning: () => false,   // the guard already refused a running sync and holds auto sync off
        });
    }).catch((err) => ({ ok: false, reason: 'error', message: err.message }));
    if (!res) return;
    H.progress(S, { label: 'Opening the library…' });
    try { await S.lib.refresh(); } catch (err) { console.warn('[conversion] the downloaded library could not be read yet', err); }
    const manifest = await S.core.conversionStatus(S.ctx.kv);
    if (res.reason === 'converted-here' || !manifest) return H.render(S.box.parentElement, S.close, { prompt: S.prompt });
    if (res.ok) { window.dispatchEvent(new CustomEvent('libraryDataChanged')); return viewDownloadDone(S, H, manifest, { justNow: true, ms: Date.now() - t0 }); }
    return viewDownloadUnfinished(S, H, manifest);
}

export function viewDownloadUnfinished(S, H, m) {
    const why = m.stopped?.reason === 'cancelled' ? 'The download was cancelled.' : `The download did not finish${m.stopped?.reason ? `: ${m.stopped.reason}` : ''}.`;
    H.show(S,
        H.lead(`${why} The files downloaded so far were kept.`),
        H.list([['Started', H.day(m.startedAt)], ...(m.counts ? [['Files in the new library', String(m.counts.files)]] : []), ['Converted', convertedWhere(H, m.marker)]]),
        H.notes(['Continue downloads what is still missing.', 'Your current library is not changed.']),
        H.actions(H.button('Continue', () => startDownload(S, H, { marker: m.marker }), { primary: true, id: 'convDownloadBtn' }),
            S.prompt ? H.button('Not now', () => S.prompt.later(), { id: 'convLaterBtn' }) : null));
}

export function viewDownloadDone(S, H, m, { justNow = false, ms = null } = {}) {
    H.show(S,
        H.lead(`${justNow ? 'Downloaded.' : `Downloaded ${H.day(m.finishedAt)}.`} This is the library converted ${convertedWhere(H, m.marker)}.`),
        H.list([['Files in the new library', String(m.counts?.files ?? 0)], ['Songs and books now listed', String(S.lib.listSongs().length)], ...(ms ? [['Time', H.seconds(ms)]] : [])]),
        H.notes([m.oldRemovedAt ? `The old library was removed ${H.day(m.oldRemovedAt)}.` : 'Your current library on this device was not changed or removed.',
            'Undo removes this library from this device only. Your cloud library stays as it is.']),
        H.actions(S.prompt ? H.button('Open your library', () => S.prompt.done(), { primary: true, id: 'convOpenBtn' }) : null,
            m.oldRemovedAt ? null : H.button('Undo', () => H.undo(S, m), { id: 'convUndoBtn' })));
}
