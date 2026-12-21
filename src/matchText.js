// matchText.js
// How two names (title, artist, album) are compared. Letters of every alphabet count. The accents of Latin letters do not
// ("Motörhead" is "Motorhead"); the marks of other alphabets are part of the letter and stay ("й" is not "и").

/** A name in the form the comparisons start from: lower case, Latin letters without their accents. */
export function foldForMatching(text) {
    return String(text || '')
        .normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC')
        .toLowerCase();
}

/**
 * The folded name without its punctuation, each run of it replaced by `gap`. A name that is all punctuation ("?", "!!!")
 * is kept as it is, so it does not become the same empty name as every other one.
 */
export function matchKey(text, gap = '') {
    const folded = foldForMatching(text);
    const bare = folded.replace(/[^\p{L}\p{M}\p{N}_\s]+/gu, gap).replace(/\s+/g, ' ').trim();
    return bare || folded.trim();
}
