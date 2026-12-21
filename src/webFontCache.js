// webFontCache.js
// A browser on Remote access keeps the SoundFonts it has played, in IndexedDB (the Cache API is not there over plain http). A font's id never changes
// what it names, so a kept one is good while its size matches. Anything failing here reads from the computer as before.
const DB_NAME = 'majestictab_web_fonts';
const STORE = 'fonts';

const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

async function open(factory) {
    const req = factory.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    return done(req);
}

export async function cachedFont(id, size, read, factory = globalThis.indexedDB) {
    let db = null;
    try {
        db = await open(factory);
        const kept = await done(db.transaction(STORE).objectStore(STORE).get(id));
        if (kept && (!size || kept.data.byteLength === size)) { db.close(); return kept.data; }
    } catch (err) { console.warn('[soundfonts] the kept copy could not be read', err); }
    const data = await read();
    try { await done(db.transaction(STORE, 'readwrite').objectStore(STORE).put({ id, data })); } catch (err) { console.warn('[soundfonts] not kept in this browser', err); }
    db?.close();
    return data;
}
