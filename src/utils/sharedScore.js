// utils/sharedScore.js
// One parse of a Guitar Pro file for everything that reads it while a song opens: the bar times, the tuning, then the
// reader. alphaTab's model of a long song is hundreds of megabytes to build, and a phone's web view is closed when a few
// of them pile up before they are collected.

const HOLD_MS = 10000; // long enough for a song to open; a file nothing opens is not kept

let held = null; // { bytes, score, timer }

const same = (a, b) => a === b || (a.length === b.length && a.every((v, i) => v === b[i]));

function drop() {
    clearTimeout(held?.timer);
    held = null;
}

/** The parsed score of the file, for reading only: the next caller gets the same object. Throws as alphaTab does. */
export function readScore(alphaTab, bytes) {
    if (held && same(held.bytes, bytes)) return held.score;
    drop();
    const score = alphaTab.importer.ScoreLoader.loadScoreFromBytes(bytes, new alphaTab.Settings());
    const timer = setTimeout(drop, HOLD_MS);
    timer.unref?.(); // in Node
    held = { bytes, score, timer };
    return score;
}

/** The parsed score of the file for a caller that changes it: nobody else is given it again. */
export function takeScore(alphaTab, bytes) {
    const score = readScore(alphaTab, bytes);
    drop();
    return score;
}
