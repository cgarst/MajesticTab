// Replaces the library with the invented demo artists (demo_library.json) and their album sleeves.
// Called in the page with [demo, covers]; used by store_screenshots.py and landing/capture.mjs.
async ([d, covers]) => {
    const m = await import('/src/libraryStore.js');
    const mb = await import('/src/musicbrainz.js');
    await m.clearAllLibraryData();
    for (let n = 0; n < 100 && !globalThis.majesticFolderLibrary; n++) await new Promise((r) => setTimeout(r, 100));
    const lib = globalThis.majesticFolderLibrary;
    if (!lib) throw new Error('Folder library is not available');
    await lib.refresh();
    const paths = lib.listSongs().map((s) => s.path);
    if (paths.length) {
        const plan = await lib.planBulkRemove({ paths, mode: 'all' });
        if (plan) await lib.applyBulkRemove(plan, { confirmed: true });
    }
    await lib.clearRecents();
    const artCache = typeof caches !== 'undefined' ? await caches.open('majestictab_art_cache_v1') : null;
    let i = 0, k = 0;
    for (const [artist, albums] of Object.entries(d.library)) {
        let year = 2008;
        for (const [album, tracks] of Object.entries(albums)) {
            year += 2; let tn = 1;
            const slug = (artist + '_' + album).replace(/[^\w]/g, '_').toLowerCase();
            const albumMbid = 'demo-' + slug;
            const coverData = covers[artist + '|' + album];
            if (artCache && coverData) {
                const artUrl = mb.getCoverArtUrl(albumMbid, null, 250);
                const blob = await (await fetch(coverData)).blob();
                await artCache.put(artUrl, new Response(blob, {
                    status: 200,
                    headers: { 'content-type': 'image/jpeg', 'x-majestictab-cached-at': String(Date.now()) },
                }));
            }
            for (const title of tracks) {
                const tuning = d.tunings[i++ % d.tunings.length];
                const stringCount = /^7/.test(tuning) ? 7 : 6;
                const song = { title, artist, album, year, trackNumber: tn++, albumMbid, tuning, stringCount };
                k++;
                const scores = [];
                if (k % 4 !== 0) {
                    const ft = ['gp', 'gp', 'pdf', 'gp', 'txt'][k % 5], ext = { gp: 'gp5', pdf: 'pdf', txt: 'txt' }[ft];
                    scores.push({ name: title + '.' + ext, data: new TextEncoder().encode('demo-' + slug + '-' + tn), tuning, stringCount });
                }
                await lib.addMusic({ song, scores }, { reread: false });
            }
        }
    }
    await lib.refresh();
}
