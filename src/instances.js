// instances.js
// The MusicBrainz and Cover Art Archive instances a person runs themselves, used in place of the public ones
// (Settings, Data management). Local to the device: never synced, never in a backup.
//
// Only requests are redirected. The library, packs and kept answers hold the public cover addresses, so a private
// instance's address never leaves the device and changing it moves every cover at once. There is no fallback to the
// public instance: a person who set an instance is not sent elsewhere when it is down.

export const MB_INSTANCE_KEY = 'majestictab_mb_instance';
export const ART_INSTANCE_KEY = 'majestictab_caa_instance';
const PUBLIC_MB = 'https://musicbrainz.org';
const PUBLIC_ART = 'https://coverartarchive.org';

function read(key) {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
}

/** A host on this computer or the home network, where an instance rarely has a certificate. */
const isLocalHost = (host) => /^(localhost|\[.*\]|[^.]+|.+\.(local|lan|home\.arpa)|(10|127)(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])(\.\d+){2})$/i.test(host);

/**
 * The address a person typed, as a base with no trailing slash: '' for an empty field, null for one that is not a
 * web address. Without a scheme, a local host gets http and any other https.
 */
export function cleanInstanceAddress(text) {
    const typed = String(text ?? '').trim();
    if (!typed) return '';
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed);
    try {
        const url = new URL(hasScheme ? typed : 'https://' + typed);
        if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
        if (!hasScheme && isLocalHost(url.hostname)) url.protocol = 'http:';
        return (url.origin + url.pathname).replace(/\/+$/, '').replace(/\/ws(\/2)?$/, '');
    } catch { return null; }
}

/** Keeps the address for `key`; an empty field or the public instance's own address removes it. */
export function setInstance(key, address) {
    const own = address && address !== (key === MB_INSTANCE_KEY ? PUBLIC_MB : PUBLIC_ART);
    if (own) localStorage.setItem(key, address);
    else localStorage.removeItem(key);
}

export const getInstance = (key) => read(key);

/** The base of the MusicBrainz web service. */
export const musicBrainzApi = () => `${read(MB_INSTANCE_KEY) || PUBLIC_MB}/ws/2`;

/** Whether a request goes to the public MusicBrainz, whose rate limit applies. */
export const isPublicMusicBrainz = (url) => url.startsWith(PUBLIC_MB + '/');

export const hasArtInstance = () => Boolean(read(ART_INSTANCE_KEY));

/** Where to load a cover from: a public Cover Art Archive address moved to the instance, any other as it is. */
export function artSource(url) {
    const instance = read(ART_INSTANCE_KEY);
    return instance && url?.startsWith(PUBLIC_ART + '/') ? instance + url.slice(PUBLIC_ART.length) : url;
}

/** The public address of a cover, from the address it is loaded from. */
export function publicArtUrl(src) {
    const instance = read(ART_INSTANCE_KEY);
    return instance && src?.startsWith(instance + '/') ? PUBLIC_ART + src.slice(instance.length) : src;
}
