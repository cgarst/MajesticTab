// conversionDownloadUi.js
// The cloud hand-over, step 1 (storage/conversionMarker.js, decided 2026-11-28): one device converts, the others download. A device whose sync
// location holds the marker another device left after converting is offered that library at its startup prompt (conversionPrompt.js) instead of
// converting its own. Download runs a confirmed tree sync into the empty new library (runDownload in storage/libraryConversion.js), with progress
// and Cancel; a stopped download continues from what is there. The old library is not touched and stays removable later. Undo is not offered
// (decided 2026-11-29).
// Step 2 (conversionLateEdits.js): what in this device's old library differs from the old cloud copy the other device converted is carried over
// after the download (counted before Download, listed after: added, already the same, removed here, not carried, with the reason).
// The building blocks (show, list, progress, guard...) come from conversionUi.js as `H`, so both screens look and behave the same.

// "converted on a Mac, Nov 28, 2026" / "converted in a web browser on Windows, …" (the marker's device label, folderLibrary.deviceLabel)
const convertedWhere = (H, mk) => { const d = mk?.device || 'another device'; return `${/^a web browser/.test(d) ? 'in' : 'on'} ${d}${mk?.at ? `, ${H.day(mk.at)}` : ''}`; };
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** What changed here after the conversion (read only), or null when it can't be read. */
async function lateEditsOf(place, marker) {
    try { return await (await import('./conversionLateEdits.js')).collectLateEdits({ marker, location: place?.location || '', remote: place?.remote || null }); } catch (err) { console.warn('[conversion] could not look for changes made here after the conversion', err); return null; }
}
/** One line for the offer: what will be carried over. */
function carryLine(late) {
    if (!late) return 'Changes made on this device after that conversion could not be checked, so none will be carried over.';
    if (!late.known) return late.notCarried[0];
    const n = late.carry.length, l = late.setlists.length;
    if (!n && !l) return 'Nothing on this device changed after that conversion.';
    const what = [n ? plural(n, 'song') : '', l ? plural(l, 'setlist') : ''].filter(Boolean).join(' and ');
    if (late.method === 'time') return `${what} changed on this device after that conversion, matched by time because the other device has an older version of MajesticTab. ${n + l === 1 ? 'It is' : 'They are'} added to the downloaded library.`;
    const one = n + l === 1;
    return `${what} on this device ${one ? 'differs' : 'differ'} from what the other device converted. ${one ? 'It is' : 'They are'} added to the downloaded library where ${one ? 'it still differs' : 'they still differ'}.`;
}

/** What Download brings down: the online-only rule of every sync (storage/onlineOnly.js), off when "Keep all files on device" is on. */
function keepNote() {
    let keepAll = false;
    try { keepAll = globalThis.localStorage?.getItem('majestictab_sync_hybrid') === '0'; } catch { keepAll = false; }
    return keepAll
        ? 'Every file is downloaded, because Keep all files on device is on in Settings.'
        : 'Every song is listed, and pinned songs and songs in setlists are downloaded whole. Other recordings, packs and scores stay in your sync location until you open them. To download everything, turn on Keep all files on device in Settings.';
}

/** The sync location to download from: the one the prompt found, or (Settings, a later start) this device's location opened again. */
async function downloadPlace(S) {
    if (S.prompt?.download?.remote) return S.prompt.download;
    try { return await (await import('./conversionPrompt.js')).openSyncLocation(); } catch { return null; }
}

export async function viewDownload(S, H, d) {
    const late = await lateEditsOf(await downloadPlace(S), d.marker);   // a count before Download; read only, and read again when it starts
    H.show(S,
        H.lead(`Your library was converted ${convertedWhere(H, d.marker)}. Download it to this device.`),
        Number.isFinite(d.marker?.songs) ? H.list([['Songs and books', String(d.marker.songs)]]) : null,
        H.notes([keepNote(), 'Your current library is not changed or removed. You can remove it later in Settings to free the space.', carryLine(late)]),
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
        const marker = d?.marker || null;
        return S.core.runDownload({
            kv: S.ctx.kv, store: S.ctx.store, marker, location: place.location,
            // step 2: after the download, what changed here after the conversion (read again now), written create-only, merged or as conflict copies
            carry: async ({ shouldStop }) => {
                const late = await lateEditsOf(place, marker);
                if (!late) return { known: false, carried: [], setlists: [], deleted: [], notCarried: ['Changes made on this device after the conversion could not be read, so none were carried over.'] };
                H.progress(S, { label: 'Adding what changed on this device…' });
                return (await import('./conversionLateEdits.js')).carryLateEdits({ store: S.ctx.store, late, rule: marker?.rule || null, deviceId: S.ctx.deviceId, shouldStop });
            },
            syncTree: ({ shouldStop, onProgress }) => S.lib.syncTree(place.remote, { location: place.location, auto: false, confirmed: true, shouldStop, onProgress }),
            shouldStop: () => S.stop,
            // counted by the files that come down: the ones kept in the cloud only are recorded, not downloaded
            onProgress: (p) => {
                const file = p.name ? ` · ${p.name.split('/').pop()}` : '';
                if (p.phase === 'details') { if (p.total > 0) H.progress(S, { label: 'Reading the files kept in your sync location…', detail: `${p.current} of ${p.total}${file}`, value: (p.current / p.total) * 100 }); return; }
                if (p.phase === 'library') { H.progress(S, { label: 'Listing your songs…' }); return; }
                if (p.phase === 'settings') { H.progress(S, { label: 'Adding your SoundFonts and search providers…' }); return; }
                const [cur, tot] = Number.isFinite(p.fetchTotal) ? [p.fetched, p.fetchTotal] : [p.current, p.total];
                if (tot > 0) H.progress(S, { label, detail: `${cur} of ${tot}${file}`, value: (cur / tot) * 100 });
            },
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

/** What the download carried over from this device, and what it didn't (with why): the manifest's `carried` report. */
function carriedNodes(H, c) {
    if (!c) return [];
    if (c.error) return [H.notes([`Changes made on this device after the conversion could not all be added: ${c.error}`])];
    const out = [];
    const songs = c.carried || [];
    if (songs.length || (c.setlists || []).length) {
        out.push(H.sub('Added from this device'));
        out.push(H.list([...songs.slice(0, 20).map((x) => [x.name, x.why.join(', ')]), ...(c.setlists || []).map((l) => [l.name, 'setlist changed'])]));
        if (songs.length > 20) out.push(H.more(`and ${songs.length - 20} more`));
        const w = c.written;
        if (w?.copies?.length) out.push(H.notes([`${plural(w.copies.length, 'file')} differed from the downloaded one. Both are kept: this device's copy is named "(conflict …)".`]));
        if (w?.failed?.length) out.push(H.notes([`${plural(w.failed.length, 'file')} could not be added: ${w.failed.slice(0, 3).map((f) => f.path.split('/').pop()).join(', ')}.`]));
        if (w?.stopped) out.push(H.notes(['Adding them was cancelled part way.']));
    }
    if ((c.same || []).length) {
        out.push(H.sub('Already the same in the download'));
        out.push(H.list(c.same.slice(0, 20)));
        if (c.same.length > 20) out.push(H.more(`and ${c.same.length - 20} more`));
    }
    const not = [...(c.notCarried || [])];
    if ((c.deleted || []).length) {
        out.push(H.sub('Removed on this device, still in the new library'));
        out.push(H.list(c.deleted.slice(0, 20)));
        if (c.deleted.length > 20) out.push(H.more(`and ${c.deleted.length - 20} more`));
    }
    if (not.length) { out.push(H.sub('Not carried over')); out.push(H.notes(not)); }
    return out;
}

export function viewDownloadDone(S, H, m, { justNow = false, ms = null } = {}) {
    const offers = H.el('div', 'conv-offers');   // remove the old library, from this device and from the cloud (conversionUi.js oldLibraryOffers)
    H.show(S,
        H.lead(`${justNow ? 'Downloaded.' : `Downloaded ${H.day(m.finishedAt)}.`} This is the library converted ${convertedWhere(H, m.marker)}.`),
        H.list([['Songs and books now listed', String(S.lib.listSongs().length)], ['Files downloaded', String(m.counts?.received ?? 0)],
            ...(m.counts?.listed ? [['Kept in your sync location until opened', String(m.counts.listed)]] : []), ...(ms ? [['Time', H.seconds(ms)]] : [])]),
        ...carriedNodes(H, m.carried),
        H.notes([m.oldRemovedAt ? `The old library was removed ${H.day(m.oldRemovedAt)}.` : 'The old library on this device was not changed or removed.']),
        offers,
        H.actions(S.prompt ? H.button('Open your library', () => S.prompt.done(), { primary: true, id: 'convOpenBtn' }) : null));
    H.offers(S, offers);
}
