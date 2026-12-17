// castCount.js
// The metronome and count-in of a cast, as timing and samples only (no page access). The TV has one finished stream, so the
// metronome is mixed into the song's sound, and a count-in is a short piece put into the stream where Play was pressed: the
// picture holds there while it counts. "Song" seconds are the sound without that piece, "stream" seconds the TV's clock.

/** Stream seconds to song seconds; all of the count-in is the place it was put at. */
export function toSong(lead, seconds) {
    if (!lead || seconds < lead.at) return seconds;
    return Math.max(lead.at, seconds - lead.length);
}

/** Song seconds to stream seconds, past the count-in for its own place: only Play goes to the count-in itself. */
export function toStream(lead, seconds) {
    return !lead || seconds < lead.at ? seconds : seconds + lead.length;
}

export const inCountIn = (lead, seconds) => Boolean(lead) && seconds >= lead.at && seconds < lead.at + lead.length;

/**
 * The count-in for playing from `atMs` of the song: the beats of the bar there and the time between two of them.
 * `beats` are the score's `{ tick, accent }` in order, `msAt` says when a tick is heard.
 * @returns {{ beats: number, intervalMs: number, isBeatOne: boolean } | null}
 */
export function countInBar(beats, msAt, atMs) {
    if (!beats?.length) return null;
    let i = 0;
    while (i < beats.length - 1 && msAt(beats[i].tick) < atMs - 1) i++;
    while (i > 0 && !beats[i].accent) i--;
    let count = 1;
    while (beats[i + count] && !beats[i + count].accent) count++;
    const start = msAt(beats[i].tick);
    const end = beats[i + count] ? msAt(beats[i + count].tick)
        : start + (i > 0 ? start - msAt(beats[i - 1].tick) : 500) * count;
    const intervalMs = Math.min(3000, Math.max(100, (end - start) / count)) || 500;
    return { beats: count, intervalMs, isBeatOne: atMs <= msAt(beats[0].tick) + 40 };
}

/**
 * Adds a click into interleaved stereo `chunks` (of any lengths) at each of `clicks` (`{ ms, accent }`), in place.
 * `sounds` holds the two clicks as mono samples at `rate`. The mix is kept from clipping.
 */
export function addClicks(chunks, clicks, sounds, rate) {
    const starts = [];
    let frames = 0;
    for (const chunk of chunks) { starts.push(frames); frames += chunk.length / 2; }
    let c = 0;
    for (const click of [...clicks].sort((a, b) => a.ms - b.ms)) {
        const from = Math.round((click.ms * rate) / 1000);
        if (!(from >= 0 && from < frames)) continue;
        while (c < chunks.length - 1 && starts[c + 1] <= from) c++;
        const sound = click.accent ? sounds.accent : sounds.normal;
        let chunk = c;
        for (let i = 0; i < sound.length && from + i < frames; i++) {
            while (from + i >= starts[chunk] + chunks[chunk].length / 2) chunk++;
            const at = 2 * (from + i - starts[chunk]);
            for (let side = 0; side < 2; side++) chunks[chunk][at + side] = Math.max(-1, Math.min(1, chunks[chunk][at + side] + sound[i]));
        }
    }
}
