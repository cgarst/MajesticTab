// storage/layoutNames.js
// Pure naming and fingerprint rules for the song-folder layout (stage 2 of the song-folder plan). Nothing uses this yet: it
// writes the rules down as code so stage 3 and 4 start from tested helpers instead of prose. No DOM, no storage.
//
// Names here are stricter than checkStorePath (contract.js), never looser: a name that passes `layoutNameProblems` also passes
// checkStorePath, so a tree built from these names is valid on every backend and on Windows, macOS and Linux disks.
// The contract's own limits (900 characters a path, 200 a segment) stay the outer bound; the app's own are lower (below).

/** Longest folder name the app creates, in UTF-16 units. The contract allows 200; Windows' 260-character path limit decides. */
export const MAX_NAME_CHARS = 100;
/** Longest name the app creates in UTF-8 bytes (most Linux and macOS file systems stop at 255). */
export const MAX_NAME_BYTES = 240;

// The contract's bad characters (backslash, controls, : * ? " < > |) plus "/" (a segment cannot hold its own separator),
// the C1 controls, bidirectional and invisible format characters (a spoofing risk in a file list), and the two non-characters.
const INVALID = /[\\/\u0000-\u001f\u007f-\u009f:*?"<>|​-‏‪-‮⁠-⁩﻿￾￿]/g;
const RESERVED_WINDOWS = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³])$/i;

/** Compares names: NFC, then lower case. The same fold the folder store uses for its case-twin checks. */
export const foldName = (name) => String(name).normalize('NFC').toLowerCase();

const utf8Length = (s) => new TextEncoder().encode(s).length;

/** Windows reserves these with or without an extension: "CON", "con.txt", "COM1.mpak". */
export const isReservedWindowsName = (name) => RESERVED_WINDOWS.test(String(name).split('.')[0].trimEnd());

/**
 * What is wrong with `name` as one segment of the layout, as a list of codes (empty when it is fine). `kind` is 'folder' or 'file':
 * a folder must not end in ".mpak" (SPEC 3.2 rule 1 asks a tool not to, so a directory is not mistaken for an archive).
 */
export function layoutNameProblems(name, { kind = 'file' } = {}) {
    const out = [];
    const s = String(name ?? '');
    if (!s.trim()) { out.push('empty'); return out; }
    if (new RegExp(INVALID.source).test(s)) out.push('invalid-character');
    if (s !== s.normalize('NFC')) out.push('not-nfc');
    if (/[ .]$/.test(s)) out.push('trailing-space-or-dot');
    if (/^\s/.test(s)) out.push('leading-space');
    if (s.startsWith('.')) out.push('leading-dot');
    if (isReservedWindowsName(s)) out.push('reserved-windows-name');
    if (s.length > MAX_NAME_CHARS || utf8Length(s) > MAX_NAME_BYTES) out.push('too-long');
    if (kind === 'folder' && /\.mpak$/i.test(s)) out.push('mpak-suffix');
    return out;
}

/** Cuts to the limits on code point boundaries, so a surrogate pair is never split. */
function truncate(s, maxChars, maxBytes) {
    let out = '';
    for (const ch of s) {
        if (out.length + ch.length > maxChars || utf8Length(out + ch) > maxBytes) break;
        out += ch;
    }
    return out;
}

// What a file name keeps when it is cut: a short last part such as " - Bass" (a stem's instrument) and the extension.
const FILE_TAIL = /^(.*?)( - [^-.]{1,20})?(\.[A-Za-z0-9]{1,8})?$/su;

/** `name` with `add` (a " (2)") before any extension, cut to the limits. A file is cut ahead of its last part and extension, never through them. */
function fitName(name, { kind, maxChars, maxBytes, add = '' }) {
    const [, head, part = '', ext = ''] = kind === 'file' ? FILE_TAIL.exec(name) : [name, name];
    const tail = `${part}${add}${ext}`;
    if (head.length + tail.length <= maxChars && utf8Length(head + tail) <= maxBytes) return head + tail;
    return truncate(head, maxChars - tail.length, maxBytes - utf8Length(tail)).replace(/[\s.]+$/, '') + tail;
}

/**
 * The name the app gives a folder or file made from `raw` (a title, an artist, a file name): invalid characters become "_",
 * the result is NFC, trimmed, never ends in a space or dot, never starts with a dot, avoids a Windows reserved name (a "_" is
 * added) and the ".mpak" ending on a folder, and fits the limits (a long file name keeps its extension, see fitName). An empty result becomes `fallback`. Cleaning never invents
 * words, so "AC/DC" is "AC_DC" and the real value belongs in song.json (layout plan, Principle 2).
 */
export function cleanLayoutName(raw, { kind = 'folder', fallback = 'Untitled', maxChars = MAX_NAME_CHARS, maxBytes = MAX_NAME_BYTES } = {}) {
    let s = String(raw ?? '').normalize('NFC').replace(INVALID, '_').trim();
    if (/^[.\s]*$/.test(s)) s = '';
    s = s.replace(/^\.+/, (dots) => '_'.repeat(dots.length));
    s = fitName(s.replace(/[\s.]+$/, ''), { kind, maxChars, maxBytes });
    if (!s) s = fallback;
    if (isReservedWindowsName(s)) s = `${s}_`;
    if (kind === 'folder' && /\.mpak$/i.test(s)) s = `${s}_`.replace(/[\s.]+$/, '');
    return fitName(s, { kind, maxChars, maxBytes }) || fallback;
}

/**
 * `name` made unique among `taken` (folded names already in the parent) by adding " (2)", " (3)" ... before any extension
 * for a file. A name that is not taken is returned as it is.
 */
export function uniqueName(name, taken, { kind = 'folder' } = {}) {
    const has = (n) => taken.has(foldName(n));
    if (!has(name)) return name;
    for (let i = 2; ; i++) {
        const candidate = fitName(name, { kind, maxChars: MAX_NAME_CHARS, maxBytes: MAX_NAME_BYTES, add: ` (${i})` });
        if (!has(candidate)) return candidate;
    }
}

/** Files no reader or fingerprint sees: a writer's temporary file and the file managers' own droppings. */
export const isInvisibleFile = (path) => {
    const name = String(path).split('/').pop();
    return /\.part$/i.test(name) || /^\._/.test(name) || /^(\.ds_store|thumbs\.db|desktop\.ini)$/i.test(name);
};

// cyrb53: a small 53-bit string hash. It only detects change in a listing; it is not a content hash and protects nothing.
function cyrb53(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * A fingerprint of the files `list()` returned for one folder (a song): path, size and version of each visible file, in a fixed
 * order, so a change in any of them gives another value and a reordered listing gives the same. It never reads a file.
 * Versions are opaque and differ by backend, so a fingerprint is only comparable with one taken on the same location.
 */
export function listingFingerprint(entries) {
    const lines = (entries || [])
        .filter((e) => e && !isInvisibleFile(e.path))
        .map((e) => `${e.path}\n${e.size ?? ''}\n${e.version ?? ''}`)
        .sort();
    return `${lines.length}:${cyrb53(lines.join('\u0000'))}`;
}

/** Top-level names no artist may take (layout 2.6): the tree's own, and those of the earlier sync-store layout, which may sit beside it. */
export const RESERVED_TOP_LEVEL = Object.freeze(['_library', 'soundfonts', 'classtab', 'profile.json', 'packs', 'library.json', 'blobs', 'manifests', 'tombstones.json']);
/** Names a file may not take inside a song folder (layout 2.6). */
export const RESERVED_IN_SONG = Object.freeze(['sync', 'song.json', 'book.json']);
