// scoreEvents.js
// The score's notes and drum hits on the `scoreMs` axis, for automatic mapping. They come from the events AlphaTab's
// MIDI file generator writes, which have repeats expanded as the played bars do. Pure: it takes the events and the
// two event type numbers, so it needs no AlphaTab (unit tested in tests/audioSync/align.test.mjs).

import { tickToScoreMs } from './scorePositions.js';

const DRUM_CHANNEL = 9;

/**
 * @param {Array<{ type: number, tick: number, channel: number, track: number, noteKey: number, noteVelocity: number }>} events
 * @param {object} timeline from `buildScoreTimeline`
 * @param {{ noteOn: number, noteOff: number }} types
 * @returns {Array<{ startMs: number, endMs: number, key: number, velocity: number, drum: boolean }>} by start time
 */
export function scoreNotes(events, timeline, types) {
    const open = new Map();
    const notes = [];
    for (const e of [...events].sort((a, b) => a.tick - b.tick)) {
        if (e.type !== types.noteOn && e.type !== types.noteOff) continue;
        const id = `${e.track}:${e.channel}:${e.noteKey}`;
        if (e.type === types.noteOn && e.noteVelocity > 0) {
            const note = {
                startMs: tickToScoreMs(timeline, e.tick), endMs: null, key: e.noteKey,
                velocity: Math.min(1, e.noteVelocity / 127), drum: e.channel === DRUM_CHANNEL,
            };
            if (!open.has(id)) open.set(id, []);
            open.get(id).push(note);
            notes.push(note);
        } else {
            const note = open.get(id)?.shift();
            if (note) note.endMs = tickToScoreMs(timeline, e.tick);
        }
    }
    for (const note of notes) {
        if (note.endMs === null || note.endMs <= note.startMs) note.endMs = note.startMs + 100;
    }
    return notes.sort((a, b) => a.startMs - b.startMs);
}
